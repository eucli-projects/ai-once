package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	textSelectionProtocolID      = "text-selection.actions"
	textSelectionProtocolVersion = "1.0.0"
	textSelectionServiceKey      = textSelectionProtocolID + "@" + textSelectionProtocolVersion
	textSelectionBasePath        = "/fw-services/" + textSelectionProtocolID + "/" + textSelectionProtocolVersion
	textSelectionActionAskOnce   = "ask-once"
	maxServiceRequestBodyBytes   = 1 << 20
	maxOptionsPageLimit          = 200
)

type textSelectionConnectionInfo struct {
	Transport string                  `json:"transport"`
	BaseURL   string                  `json:"baseUrl"`
	Auth      textSelectionAuthConfig `json:"auth"`
}

type textSelectionAuthConfig struct {
	Type  string `json:"type"`
	Token string `json:"token"`
}

type textSelectionOptionItem struct {
	Value       any    `json:"value"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	Icon        string `json:"icon,omitempty"`
}

type textSelectionValueSource struct {
	Kind               string                    `json:"kind"`
	Options            []textSelectionOptionItem `json:"options,omitempty"`
	DependsOn          []string                  `json:"dependsOn,omitempty"`
	SupportsSearch     bool                      `json:"supportsSearch,omitempty"`
	SupportsPagination bool                      `json:"supportsPagination,omitempty"`
}

type textSelectionParameterDescriptor struct {
	Name        string                    `json:"name"`
	Label       string                    `json:"label"`
	Description string                    `json:"description,omitempty"`
	Type        string                    `json:"type"`
	Semantic    string                    `json:"semantic,omitempty"`
	Required    bool                      `json:"required"`
	ValueSource *textSelectionValueSource `json:"valueSource,omitempty"`
}

type textSelectionOutputDescriptor struct {
	HasData      bool           `json:"hasData"`
	TextOptional bool           `json:"textOptional"`
	Description  string         `json:"description,omitempty"`
	Schema       map[string]any `json:"schema,omitempty"`
}

type textSelectionActionDescriptor struct {
	ID             string                             `json:"id"`
	Name           string                             `json:"name"`
	Description    string                             `json:"description,omitempty"`
	SelectionParam string                             `json:"selectionParam"`
	Parameters     []textSelectionParameterDescriptor `json:"parameters"`
	Output         *textSelectionOutputDescriptor     `json:"output,omitempty"`
}

type textSelectionActionsResponse struct {
	Protocol string                          `json:"protocol"`
	Version  string                          `json:"version"`
	Actions  []textSelectionActionDescriptor `json:"actions"`
}

type textSelectionOptionsRequest struct {
	ActionID  string         `json:"actionId"`
	Parameter string         `json:"parameter"`
	Arguments map[string]any `json:"arguments"`
	Search    string         `json:"search,omitempty"`
	Cursor    *string        `json:"cursor,omitempty"`
	Limit     *int           `json:"limit,omitempty"`
}

type textSelectionOptionsResponse struct {
	Options    []textSelectionOptionItem `json:"options"`
	NextCursor *string                   `json:"nextCursor"`
	HasMore    bool                      `json:"hasMore"`
}

type textSelectionExecuteRequest struct {
	ActionID  string          `json:"actionId"`
	Arguments map[string]any  `json:"arguments"`
	RequestID string          `json:"requestId,omitempty"`
	TimeoutMS json.RawMessage `json:"timeoutMs,omitempty"`
}

type textSelectionExecuteResponse struct {
	Status string `json:"status"`
	Text   string `json:"text,omitempty"`
	Data   any    `json:"data,omitempty"`
}

type textSelectionErrorBody struct {
	Code    string            `json:"code"`
	Message string            `json:"message"`
	Fields  map[string]string `json:"fields,omitempty"`
	Details any               `json:"details,omitempty"`
}

type textSelectionError struct {
	status int
	body   textSelectionErrorBody
}

func (e *textSelectionError) Error() string {
	return fmt.Sprintf("%s: %s", e.body.Code, e.body.Message)
}

func newTextSelectionError(status int, code, message string, fields map[string]string) *textSelectionError {
	return &textSelectionError{
		status: status,
		body: textSelectionErrorBody{
			Code:    code,
			Message: message,
			Fields:  fields,
		},
	}
}

type textSelectionServer struct {
	svc   *service
	token string
}

type runningTextSelectionService struct {
	connection textSelectionConnectionInfo
	server     *http.Server
	listener   net.Listener
}

func (r *runningTextSelectionService) close() {
	if r == nil {
		return
	}
	if r.server != nil {
		_ = r.server.Close()
	}
	if r.listener != nil {
		_ = r.listener.Close()
	}
}

func startTextSelectionService(svc *service) (*runningTextSelectionService, error) {
	token, err := generateServiceSessionToken("ai-once-tsa")
	if err != nil {
		return nil, fmt.Errorf("failed to generate text-selection service token: %w", err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("failed to bind text-selection service listener: %w", err)
	}
	addr, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		_ = listener.Close()
		return nil, errors.New("unexpected listener address type")
	}

	httpServer := &http.Server{Handler: newTextSelectionHTTPHandler(svc, token)}
	running := &runningTextSelectionService{
		connection: textSelectionConnectionInfo{
			Transport: "http",
			BaseURL:   fmt.Sprintf("http://127.0.0.1:%d%s", addr.Port, textSelectionBasePath),
			Auth: textSelectionAuthConfig{
				Type:  "bearer",
				Token: token,
			},
		},
		server:   httpServer,
		listener: listener,
	}

	go func() {
		_ = httpServer.Serve(listener)
	}()

	return running, nil
}

func generateServiceSessionToken(prefix string) (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return prefix + "-" + hex.EncodeToString(raw[:]), nil
}

func newTextSelectionHTTPHandler(svc *service, token string) http.Handler {
	server := &textSelectionServer{svc: svc, token: token}
	return http.HandlerFunc(server.serveHTTP)
}

func (s *textSelectionServer) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if !s.authorize(w, r) {
		return
	}

	switch r.URL.Path {
	case textSelectionBasePath + "/actions":
		s.handleListActions(w, r)
	case textSelectionBasePath + "/options":
		s.handleQueryOptions(w, r)
	case textSelectionBasePath + "/execute":
		s.handleExecute(w, r)
	default:
		writeServiceError(w, newTextSelectionError(http.StatusNotFound, "INVALID_REQUEST", "服务端点不存在", nil))
	}
}

func (s *textSelectionServer) authorize(w http.ResponseWriter, r *http.Request) bool {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	prefix, provided, ok := strings.Cut(auth, " ")
	if !ok || !strings.EqualFold(prefix, "Bearer") {
		writeServiceError(w, newTextSelectionError(http.StatusUnauthorized, "UNAUTHORIZED", "缺少有效的 Bearer 业务访问令牌", nil))
		return false
	}
	provided = strings.TrimSpace(provided)
	if len(provided) != len(s.token) || subtle.ConstantTimeCompare([]byte(provided), []byte(s.token)) != 1 {
		writeServiceError(w, newTextSelectionError(http.StatusUnauthorized, "UNAUTHORIZED", "业务访问令牌无效", nil))
		return false
	}
	return true
}

func (s *textSelectionServer) handleListActions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeServiceError(w, newTextSelectionError(http.StatusMethodNotAllowed, "INVALID_REQUEST", "仅支持 GET 查询动作清单", nil))
		return
	}
	writeServiceJSON(w, http.StatusOK, textSelectionActionsManifest())
}

func (s *textSelectionServer) handleQueryOptions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeServiceError(w, newTextSelectionError(http.StatusMethodNotAllowed, "INVALID_REQUEST", "仅支持 POST 查询动态选项", nil))
		return
	}
	var req textSelectionOptionsRequest
	if err := decodeServiceJSONBody(r, &req); err != nil {
		writeServiceError(w, err)
		return
	}
	resp, err := queryTextSelectionOptions(s.svc, req)
	if err != nil {
		writeServiceError(w, asTextSelectionError(err))
		return
	}
	writeServiceJSON(w, http.StatusOK, resp)
}

func (s *textSelectionServer) handleExecute(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeServiceError(w, newTextSelectionError(http.StatusMethodNotAllowed, "INVALID_REQUEST", "仅支持 POST 执行动作", nil))
		return
	}
	var req textSelectionExecuteRequest
	if err := decodeServiceJSONBody(r, &req); err != nil {
		writeServiceError(w, err)
		return
	}
	if strings.TrimSpace(req.ActionID) != textSelectionActionAskOnce {
		writeServiceError(w, newTextSelectionError(
			http.StatusNotFound,
			"ACTION_NOT_FOUND",
			fmt.Sprintf("未知划词动作: %s", strings.TrimSpace(req.ActionID)),
			nil,
		))
		return
	}
	timeoutBudget, hasBudget, timeoutErr := parseExecuteTimeoutMS(req.TimeoutMS)
	if timeoutErr != nil {
		writeServiceError(w, timeoutErr)
		return
	}
	execCtx := r.Context()
	if hasBudget {
		var cancel context.CancelFunc
		execCtx, cancel = context.WithTimeout(execCtx, timeoutBudget)
		defer cancel()
	}
	resp, err := executeTextSelectionAskOnce(execCtx, s.svc, req.Arguments)
	if err != nil {
		writeServiceError(w, asTextSelectionError(err))
		return
	}
	writeServiceJSON(w, http.StatusOK, resp)
}

func textSelectionActionsManifest() textSelectionActionsResponse {
	return textSelectionActionsResponse{
		Protocol: textSelectionProtocolID,
		Version:  textSelectionProtocolVersion,
		Actions: []textSelectionActionDescriptor{
			{
				ID:             textSelectionActionAskOnce,
				Name:           "一次性 AI 提问",
				Description:    "将选中文本交给指定工作空间与提示词模板进行一次性 AI 提问，并返回回答文本与执行元信息。",
				SelectionParam: "input",
				Parameters: []textSelectionParameterDescriptor{
					{
						Name:        "input",
						Label:       "提问内容",
						Description: "发送给 AI 的选中文本内容",
						Type:        "string",
						Semantic:    "multiline",
						Required:    true,
						ValueSource: &textSelectionValueSource{Kind: "free"},
					},
					{
						Name:        "spaceId",
						Label:       "工作空间",
						Description: "决定默认模型、历史策略与可用模板列表的 AI Once 工作空间",
						Type:        "string",
						Semantic:    "identifier",
						Required:    true,
						ValueSource: &textSelectionValueSource{
							Kind:               "dynamic",
							SupportsSearch:     true,
							SupportsPagination: true,
						},
					},
					{
						Name:        "templateId",
						Label:       "提示词模板",
						Description: "目标工作空间下的系统提示词模板，须先确定工作空间后再查询",
						Type:        "string",
						Semantic:    "identifier",
						Required:    true,
						ValueSource: &textSelectionValueSource{
							Kind:               "dynamic",
							DependsOn:          []string{"spaceId"},
							SupportsSearch:     true,
							SupportsPagination: true,
						},
					},
				},
				Output: &textSelectionOutputDescriptor{
					HasData:      true,
					TextOptional: true,
					Description:  "返回本次一次性提问所用的空间、模板、供应商、模型及历史记录落盘元信息",
					Schema: map[string]any{
						"type": "object",
						"required": []string{
							"spaceId",
							"spaceName",
							"templateId",
							"templateName",
							"providerId",
							"model",
							"historyRecorded",
							"createdAt",
						},
						"additionalProperties": false,
						"properties": map[string]any{
							"historyId":       map[string]any{"type": "string", "description": "已落盘的历史记录 ID（开启历史记录时返回）"},
							"historyRecorded": map[string]any{"type": "boolean", "description": "本次提问是否已写入 AI Once 历史记录"},
							"spaceId":         map[string]any{"type": "string", "description": "执行本次提问的工作空间 ID"},
							"spaceName":       map[string]any{"type": "string", "description": "执行本次提问的工作空间名称"},
							"templateId":      map[string]any{"type": "string", "description": "本次使用的提示词模板 ID"},
							"templateName":    map[string]any{"type": "string", "description": "本次使用的提示词模板名称"},
							"providerId":      map[string]any{"type": "string", "description": "实际调用的供应商 ID"},
							"model":           map[string]any{"type": "string", "description": "实际调用的模型 ID"},
							"createdAt":       map[string]any{"type": "string", "description": "回答生成时间（RFC3339）"},
						},
					},
				},
			},
		},
	}
}

func queryTextSelectionOptions(svc *service, req textSelectionOptionsRequest) (textSelectionOptionsResponse, error) {
	actionID := strings.TrimSpace(req.ActionID)
	if actionID != textSelectionActionAskOnce {
		return textSelectionOptionsResponse{}, newTextSelectionError(
			http.StatusNotFound,
			"ACTION_NOT_FOUND",
			fmt.Sprintf("未知划词动作: %s", actionID),
			nil,
		)
	}

	param := strings.TrimSpace(req.Parameter)
	switch param {
	case "spaceId":
		return querySpaceOptions(svc, req)
	case "templateId":
		return queryTemplateOptionsForSpace(svc, req)
	case "input":
		return textSelectionOptionsResponse{}, newTextSelectionError(
			http.StatusBadRequest,
			"OPTIONS_NOT_DYNAMIC",
			"参数 input 不支持动态选项查询",
			map[string]string{"input": "该参数不是动态选项"},
		)
	default:
		return textSelectionOptionsResponse{}, newTextSelectionError(
			http.StatusNotFound,
			"PARAMETER_NOT_FOUND",
			fmt.Sprintf("未知动作参数: %s", param),
			nil,
		)
	}
}

func querySpaceOptions(svc *service, req textSelectionOptionsRequest) (textSelectionOptionsResponse, error) {
	offset, limit, err := parseOptionsPagination(req.Cursor, req.Limit)
	if err != nil {
		return textSelectionOptionsResponse{}, err
	}
	data, err := readReadyAppData(svc)
	if err != nil {
		return textSelectionOptionsResponse{}, err
	}
	filtered := filterSpaceOptions(data.Spaces, req.Search)
	return sliceOptionPage(filtered, offset, limit), nil
}

func queryTemplateOptionsForSpace(svc *service, req textSelectionOptionsRequest) (textSelectionOptionsResponse, error) {
	spaceID, err := resolveDependencySpaceID(req.Arguments)
	if err != nil {
		return textSelectionOptionsResponse{}, err
	}
	offset, limit, err := parseOptionsPagination(req.Cursor, req.Limit)
	if err != nil {
		return textSelectionOptionsResponse{}, err
	}
	data, err := readReadyAppData(svc)
	if err != nil {
		return textSelectionOptionsResponse{}, err
	}
	space, idx := findSpaceExact(data, spaceID)
	if idx < 0 {
		return textSelectionOptionsResponse{}, newTextSelectionError(
			http.StatusNotFound,
			"SPACE_NOT_FOUND",
			fmt.Sprintf("工作空间不存在: %s", spaceID),
			map[string]string{"spaceId": "所选工作空间不存在，请重新选择"},
		)
	}
	filtered := filterTemplateOptions(space.Templates, req.Search)
	return sliceOptionPage(filtered, offset, limit), nil
}

func readReadyAppData(svc *service) (AppData, error) {
	svc.mu.Lock()
	defer svc.mu.Unlock()
	if err := svc.ensureReady(); err != nil {
		return AppData{}, newTextSelectionError(http.StatusInternalServerError, "INTERNAL_ERROR", err.Error(), nil)
	}
	data, err := svc.readData()
	if err != nil {
		return AppData{}, newTextSelectionError(http.StatusInternalServerError, "INTERNAL_ERROR", err.Error(), nil)
	}
	return data, nil
}

func resolveDependencySpaceID(args map[string]any) (string, error) {
	raw, exists := args["spaceId"]
	if !exists || raw == nil {
		return "", newTextSelectionError(
			http.StatusBadRequest,
			"MISSING_DEPENDENCY",
			"请先确定工作空间后再查询提示词模板",
			map[string]string{"spaceId": "工作空间未确定，不能查询模板"},
		)
	}
	text, ok := raw.(string)
	if !ok {
		return "", newTextSelectionError(
			http.StatusBadRequest,
			"INVALID_ARGUMENT",
			"spaceId 必须是字符串",
			map[string]string{"spaceId": "必须是字符串"},
		)
	}
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return "", newTextSelectionError(
			http.StatusBadRequest,
			"MISSING_DEPENDENCY",
			"请先确定工作空间后再查询提示词模板",
			map[string]string{"spaceId": "工作空间不能为空"},
		)
	}
	return trimmed, nil
}

func parseOptionsPagination(cursor *string, limit *int) (int, int, error) {
	offset := 0
	if cursor != nil {
		trimmed := strings.TrimSpace(*cursor)
		if trimmed != "" {
			rawOffset, ok := strings.CutPrefix(trimmed, "offset:")
			if !ok {
				return 0, 0, newTextSelectionError(http.StatusBadRequest, "INVALID_ARGUMENT", "cursor 格式不合法", map[string]string{"cursor": "无效的分页游标"})
			}
			parsed, err := strconv.Atoi(rawOffset)
			if err != nil || parsed < 0 {
				return 0, 0, newTextSelectionError(http.StatusBadRequest, "INVALID_ARGUMENT", "cursor 偏移量不合法", map[string]string{"cursor": "无效的分页游标"})
			}
			offset = parsed
		}
	}
	pageSize := 0
	if limit != nil {
		if *limit <= 0 || *limit > maxOptionsPageLimit {
			return 0, 0, newTextSelectionError(
				http.StatusBadRequest,
				"INVALID_ARGUMENT",
				fmt.Sprintf("limit 必须为 1 到 %d 之间的整数", maxOptionsPageLimit),
				map[string]string{"limit": "分页大小不合法"},
			)
		}
		pageSize = *limit
	}
	return offset, pageSize, nil
}

func filterSpaceOptions(spaces []Space, rawSearch string) []textSelectionOptionItem {
	needle := strings.ToLower(strings.TrimSpace(rawSearch))
	options := make([]textSelectionOptionItem, 0, len(spaces))
	for _, sp := range spaces {
		if needle != "" &&
			!strings.Contains(strings.ToLower(sp.Name), needle) &&
			!strings.Contains(strings.ToLower(sp.ID), needle) {
			continue
		}
		options = append(options, textSelectionOptionItem{
			Value:       sp.ID,
			Label:       sp.Name,
			Description: fmt.Sprintf("%d 个模板", len(sp.Templates)),
		})
	}
	return options
}

func filterTemplateOptions(templates []Template, rawSearch string) []textSelectionOptionItem {
	needle := strings.ToLower(strings.TrimSpace(rawSearch))
	options := make([]textSelectionOptionItem, 0, len(templates))
	for _, tpl := range templates {
		if needle != "" &&
			!strings.Contains(strings.ToLower(tpl.Name), needle) &&
			!strings.Contains(strings.ToLower(tpl.ID), needle) {
			continue
		}
		options = append(options, textSelectionOptionItem{
			Value: tpl.ID,
			Label: tpl.Name,
		})
	}
	return options
}

func sliceOptionPage(all []textSelectionOptionItem, offset, limit int) textSelectionOptionsResponse {
	if offset >= len(all) {
		return textSelectionOptionsResponse{
			Options:    []textSelectionOptionItem{},
			NextCursor: nil,
			HasMore:    false,
		}
	}
	end := len(all)
	if limit > 0 && offset+limit < end {
		end = offset + limit
	}
	var nextCursor *string
	hasMore := end < len(all)
	if hasMore {
		cursorText := fmt.Sprintf("offset:%d", end)
		nextCursor = &cursorText
	}
	return textSelectionOptionsResponse{
		Options:    all[offset:end],
		NextCursor: nextCursor,
		HasMore:    hasMore,
	}
}

func parseExecuteTimeoutMS(raw json.RawMessage) (time.Duration, bool, *textSelectionError) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return 0, false, nil
	}
	ms, err := strconv.ParseInt(trimmed, 10, 64)
	if err != nil || ms <= 0 || ms > math.MaxInt64/int64(time.Millisecond) {
		return 0, false, newTextSelectionError(
			http.StatusBadRequest,
			"INVALID_ARGUMENT",
			"timeoutMs 必须是正整数毫秒",
			map[string]string{"timeoutMs": "必须是正整数毫秒"},
		)
	}
	return time.Duration(ms) * time.Millisecond, true, nil
}

type parsedAskOnceArgs struct {
	input      string
	spaceID    string
	templateID string
}

func parseAskOnceArguments(args map[string]any) (parsedAskOnceArgs, *textSelectionError) {
	if args == nil {
		return parsedAskOnceArgs{}, newTextSelectionError(
			http.StatusBadRequest,
			"INVALID_ARGUMENT",
			"缺少 arguments 参数对象",
			map[string]string{"input": "提问内容不能为空"},
		)
	}
	input, err := requiredStringArgument(args, "input", "提问内容不能为空")
	if err != nil {
		return parsedAskOnceArgs{}, err
	}
	spaceID, err := requiredStringArgument(args, "spaceId", "工作空间不能为空")
	if err != nil {
		return parsedAskOnceArgs{}, err
	}
	templateID, err := requiredStringArgument(args, "templateId", "提示词模板不能为空")
	if err != nil {
		return parsedAskOnceArgs{}, err
	}
	return parsedAskOnceArgs{
		input:      input,
		spaceID:    spaceID,
		templateID: templateID,
	}, nil
}

func requiredStringArgument(args map[string]any, field, emptyMessage string) (string, *textSelectionError) {
	raw, exists := args[field]
	if !exists || raw == nil {
		return "", newTextSelectionError(http.StatusBadRequest, "INVALID_ARGUMENT", emptyMessage, map[string]string{field: emptyMessage})
	}
	text, ok := raw.(string)
	if !ok {
		msg := fmt.Sprintf("%s 必须是字符串", field)
		return "", newTextSelectionError(http.StatusBadRequest, "INVALID_ARGUMENT", msg, map[string]string{field: msg})
	}
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return "", newTextSelectionError(http.StatusBadRequest, "INVALID_ARGUMENT", emptyMessage, map[string]string{field: emptyMessage})
	}
	return trimmed, nil
}

func executeTextSelectionAskOnce(
	ctx context.Context,
	svc *service,
	args map[string]any,
) (textSelectionExecuteResponse, error) {
	if err := ctx.Err(); err != nil {
		return textSelectionExecuteResponse{}, mapContextExecutionError(err)
	}
	parsed, parseErr := parseAskOnceArguments(args)
	if parseErr != nil {
		return textSelectionExecuteResponse{}, parseErr
	}

	outcome, err := svc.askStrictConcurrent(ctx, parsed.spaceID, parsed.templateID, parsed.input)
	if err != nil {
		return textSelectionExecuteResponse{}, mapAskExecutionError(err)
	}

	data := map[string]any{
		"historyRecorded": outcome.historyRecorded,
		"spaceId":         outcome.entry.SpaceID,
		"spaceName":       outcome.spaceName,
		"templateId":      outcome.entry.TemplateID,
		"templateName":    outcome.templateName,
		"providerId":      outcome.entry.ProviderID,
		"model":           outcome.entry.Model,
		"createdAt":       outcome.entry.CreatedAt,
	}
	if outcome.historyRecorded && strings.TrimSpace(outcome.entry.ID) != "" {
		data["historyId"] = outcome.entry.ID
	}

	return textSelectionExecuteResponse{
		Status: "completed",
		Text:   outcome.entry.Output,
		Data:   data,
	}, nil
}

func mapContextExecutionError(err error) *textSelectionError {
	if errors.Is(err, context.DeadlineExceeded) {
		return newTextSelectionError(http.StatusGatewayTimeout, "TIMEOUT", "动作执行已超过超时上限", nil)
	}
	return newTextSelectionError(499, "CANCELLED", "动作执行已取消", nil)
}

func mapAskExecutionError(err error) *textSelectionError {
	var svcErr *textSelectionError
	if errors.As(err, &svcErr) {
		return svcErr
	}
	switch {
	case errors.Is(err, context.Canceled):
		return newTextSelectionError(499, "CANCELLED", "动作执行已取消", nil)
	case errors.Is(err, errCallerTimeout), errors.Is(err, errModelTimeout), errors.Is(err, context.DeadlineExceeded):
		return newTextSelectionError(http.StatusGatewayTimeout, "TIMEOUT", err.Error(), nil)
	case errors.Is(err, errSpaceNotFound):
		return newTextSelectionError(http.StatusNotFound, "SPACE_NOT_FOUND", err.Error(), map[string]string{"spaceId": "所选工作空间不存在，请重新选择"})
	case errors.Is(err, errTemplateNotFound):
		return newTextSelectionError(http.StatusNotFound, "TEMPLATE_NOT_FOUND", err.Error(), map[string]string{"templateId": "所选模板不存在于当前工作空间，请重新选择"})
	case errors.Is(err, errProviderNotReady), errors.Is(err, errModelNotConfigured):
		return newTextSelectionError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", err.Error(), nil)
	case errors.Is(err, errUpstreamFailed):
		return newTextSelectionError(http.StatusBadGateway, "UPSTREAM_FAILED", err.Error(), nil)
	default:
		return newTextSelectionError(http.StatusInternalServerError, "INTERNAL_ERROR", err.Error(), nil)
	}
}

func decodeServiceJSONBody(r *http.Request, dst any) *textSelectionError {
	limited := io.LimitReader(r.Body, maxServiceRequestBodyBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return newTextSelectionError(http.StatusBadRequest, "INVALID_REQUEST", "读取请求体失败", nil)
	}
	if len(raw) > maxServiceRequestBodyBytes {
		return newTextSelectionError(http.StatusRequestEntityTooLarge, "INVALID_REQUEST", "请求体过大", nil)
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return newTextSelectionError(http.StatusBadRequest, "INVALID_REQUEST", "请求体不是有效 JSON", nil)
	}
	return nil
}

func asTextSelectionError(err error) *textSelectionError {
	var svcErr *textSelectionError
	if errors.As(err, &svcErr) {
		return svcErr
	}
	return newTextSelectionError(http.StatusInternalServerError, "INTERNAL_ERROR", err.Error(), nil)
}

func writeServiceJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeServiceError(w http.ResponseWriter, err *textSelectionError) {
	writeServiceJSON(w, err.status, map[string]any{"error": err.body})
}
