package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type httpDoer interface {
	Do(*http.Request) (*http.Response, error)
}

var httpClient httpDoer = &http.Client{}

var (
	errSpaceNotFound      = errors.New("空间不存在")
	errTemplateNotFound   = errors.New("模板不存在")
	errProviderNotReady   = errors.New("供应商未就绪")
	errModelNotConfigured = errors.New("未配置模型")
	errCallerTimeout      = errors.New("调用方超时")
	errModelTimeout       = errors.New("模型请求超时")
	errUpstreamFailed     = errors.New("上游模型请求失败")
)

type domainError struct {
	sentinel error
	message  string
}

func (e *domainError) Error() string { return e.message }
func (e *domainError) Unwrap() error { return e.sentinel }

func wrapDomainError(sentinel error, message string) error {
	return &domainError{sentinel: sentinel, message: message}
}

type preparedAsk struct {
	provider            Provider
	providerID          string
	spaceID             string
	spaceName           string
	templateID          string
	templateName        string
	model               string
	initialDefaultModel string
	initialDataRevision uint64
	persistDefaultModel bool
	input               string
	images              []DraftImage
	payload             map[string]any
	timeouts            TimeoutSettings
}

type askOutcome struct {
	entry           HistoryEntry
	spaceName       string
	templateName    string
	historyRecorded bool
}

func (s *service) refreshModels(ctx context.Context, providerID string) (AppData, error) {
	data, err := s.readData()
	if err != nil {
		return data, err
	}
	idx := providerIndex(data, firstNonEmpty(providerID, data.Settings.ActiveProviderID))
	if idx < 0 {
		return data, errors.New("供应商不存在")
	}
	p := data.Settings.Providers[idx]
	if err := requireProvider(p, false); err != nil {
		return data, err
	}
	timeout := modelRequestTimeout(data.Settings.Timeouts)
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, trimSlash(p.BaseURL)+"/models", nil)
	if err != nil {
		return data, err
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(p.APIKey))
	res, err := httpClient.Do(req)
	if err != nil {
		return data, classifyModelListFailure(ctx, reqCtx, err, timeout)
	}
	defer func() { _ = res.Body.Close() }()
	body, readErr := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if readErr != nil {
		return data, classifyModelListFailure(ctx, reqCtx, readErr, timeout)
	}
	if err := ctx.Err(); err != nil {
		return data, classifyModelListFailure(ctx, reqCtx, err, timeout)
	}
	if err := reqCtx.Err(); err != nil {
		return data, classifyModelListFailure(ctx, reqCtx, err, timeout)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return data, fmt.Errorf("models HTTP %d: %s", res.StatusCode, string(body))
	}
	ids, err := parseModels(body)
	if err != nil {
		return data, err
	}
	data.Settings.Providers[idx].ModelsCache = ModelsCache{Items: ids, FetchedAt: time.Now().UnixMilli()}
	return s.saveData(data)
}

func parseModels(body []byte) ([]string, error) {
	var raw struct {
		Data   []map[string]any `json:"data"`
		Models []map[string]any `json:"models"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, err
	}
	list := raw.Data
	if len(list) == 0 {
		list = raw.Models
	}
	if list == nil {
		return nil, errors.New("models 响应格式不支持（期望 data[] 或 models[]）")
	}
	ids := make([]string, 0, len(list))
	seen := map[string]bool{}
	for _, item := range list {
		id, _ := item["id"].(string)
		id = strings.TrimSpace(id)
		if id != "" && !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	return sortedModelIDs(ids), nil
}

func (s *service) ask(ctx context.Context, req AskRequest) (HistoryEntry, error) {
	data, err := s.readData()
	if err != nil {
		return HistoryEntry{}, err
	}
	prepared, err := prepareAskFromData(data, req, false, true, s.dataRevision)
	if err != nil {
		return HistoryEntry{}, err
	}
	out, callErr := callChatCompletion(ctx, prepared.provider, prepared.payload, prepared.timeouts)
	if errors.Is(callErr, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
		return HistoryEntry{}, context.Canceled
	}
	outcome, err := s.commitAskLocked(prepared, out, callErr)
	return outcome.entry, err
}

func (s *service) askConcurrent(ctx context.Context, req AskRequest) (HistoryEntry, error) {
	outcome, err := s.runAskConcurrent(ctx, req, false, true)
	return outcome.entry, err
}

func (s *service) askStrictConcurrent(ctx context.Context, spaceID, templateID, input string) (askOutcome, error) {
	return s.runAskConcurrent(ctx, AskRequest{
		SpaceID:    spaceID,
		TemplateID: templateID,
		Input:      input,
	}, true, false)
}

func (s *service) runAskConcurrent(
	ctx context.Context,
	req AskRequest,
	strictSelection bool,
	persistDefaultModel bool,
) (askOutcome, error) {
	prepared, err := s.prepareAskWithLock(req, strictSelection, persistDefaultModel)
	if err != nil {
		return askOutcome{}, err
	}
	out, callErr := callChatCompletion(ctx, prepared.provider, prepared.payload, prepared.timeouts)
	if errors.Is(callErr, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
		return askOutcome{}, context.Canceled
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if errors.Is(ctx.Err(), context.Canceled) {
		return askOutcome{}, context.Canceled
	}
	return s.commitAskLocked(prepared, out, callErr)
}

func (s *service) prepareAskWithLock(
	req AskRequest,
	strictSelection bool,
	persistDefaultModel bool,
) (preparedAsk, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureReady(); err != nil {
		return preparedAsk{}, err
	}
	data, err := s.readData()
	if err != nil {
		return preparedAsk{}, err
	}
	return prepareAskFromData(data, req, strictSelection, persistDefaultModel, s.dataRevision)
}

func prepareAskFromData(
	data AppData,
	req AskRequest,
	strictSelection bool,
	persistDefaultModel bool,
	dataRevision uint64,
) (preparedAsk, error) {
	providerID := firstNonEmpty(req.ProviderID, data.Settings.ActiveProviderID)
	pi := providerIndex(data, providerID)
	if pi < 0 {
		return preparedAsk{}, wrapDomainError(errProviderNotReady, "供应商不存在")
	}
	space, err := resolveAskSpace(data, req.SpaceID, strictSelection)
	if err != nil {
		return preparedAsk{}, err
	}
	tpl, err := resolveAskTemplate(space, req.TemplateID, strictSelection)
	if err != nil {
		return preparedAsk{}, err
	}
	initialDefaultModel := strings.TrimSpace(space.DefaultModelByProvider[providerID])
	model := firstNonEmpty(req.Model, initialDefaultModel)
	if model == "" {
		return preparedAsk{}, wrapDomainError(errModelNotConfigured, "请选择/填写模型")
	}
	input := strings.TrimSpace(req.Input)
	if input == "" && len(req.Images) == 0 {
		return preparedAsk{}, errors.New("输入不能为空")
	}
	if err := validateImages(req.Images, data.Settings.ImageMaxCount, data.Settings.ImageMaxMB); err != nil {
		return preparedAsk{}, err
	}
	p := data.Settings.Providers[pi]
	if err := requireProvider(p, true); err != nil {
		return preparedAsk{}, wrapDomainError(errProviderNotReady, err.Error())
	}
	messages := buildMessages(tpl.SystemPrompt, input, req.Images)
	payload := map[string]any{"model": model, "messages": messages, "temperature": 0.2, "stream": false}
	return preparedAsk{
		provider:            p,
		providerID:          providerID,
		spaceID:             space.ID,
		spaceName:           space.Name,
		templateID:          tpl.ID,
		templateName:        tpl.Name,
		model:               model,
		initialDefaultModel: initialDefaultModel,
		initialDataRevision: dataRevision,
		persistDefaultModel: persistDefaultModel,
		input:               input,
		images:              req.Images,
		payload:             payload,
		timeouts:            data.Settings.Timeouts,
	}, nil
}

func resolveAskSpace(data AppData, spaceID string, strictSelection bool) (Space, error) {
	if strictSelection {
		space, si := findSpaceExact(data, spaceID)
		if si < 0 {
			return Space{}, wrapDomainError(errSpaceNotFound, fmt.Sprintf("工作空间不存在: %s", spaceID))
		}
		return space, nil
	}
	space, si := findSpace(data, spaceID)
	if si < 0 {
		return Space{}, wrapDomainError(errSpaceNotFound, "空间不存在")
	}
	return space, nil
}

func resolveAskTemplate(space Space, templateID string, strictSelection bool) (Template, error) {
	if strictSelection {
		tpl := findTemplateExact(space, templateID)
		if tpl.ID == "" {
			return Template{}, wrapDomainError(errTemplateNotFound, fmt.Sprintf("工作空间「%s」下不存在模板 %s", space.Name, templateID))
		}
		return tpl, nil
	}
	tpl := findTemplate(space, firstNonEmpty(templateID, space.ActiveTemplateID))
	if tpl.ID == "" {
		return Template{}, wrapDomainError(errTemplateNotFound, "模板不存在")
	}
	return tpl, nil
}

func (s *service) commitAskLocked(prepared preparedAsk, out string, callErr error) (askOutcome, error) {
	entry := HistoryEntry{
		ID:         newID("hist"),
		SpaceID:    prepared.spaceID,
		TemplateID: prepared.templateID,
		ProviderID: prepared.providerID,
		Model:      prepared.model,
		Input:      prepared.input,
		Output:     out,
		Images:     []ImageMeta{},
		CreatedAt:  time.Now().Format(time.RFC3339),
	}
	if callErr != nil {
		entry.Error = callErr.Error()
	}
	data, err := s.readData()
	if err != nil {
		return askOutcome{entry: entry, spaceName: prepared.spaceName, templateName: prepared.templateName}, err
	}
	space, si := findSpaceExact(data, prepared.spaceID)
	historyRecorded := false
	if si >= 0 {
		currentDefault := strings.TrimSpace(data.Spaces[si].DefaultModelByProvider[prepared.providerID])
		shouldPersistDefault := prepared.persistDefaultModel &&
			prepared.model != prepared.initialDefaultModel &&
			s.dataRevision == prepared.initialDataRevision &&
			currentDefault == prepared.initialDefaultModel
		if shouldPersistDefault {
			data.Spaces[si].DefaultModelByProvider[prepared.providerID] = prepared.model
			data.Spaces[si].UpdatedAt = time.Now().UnixMilli()
			if err := s.writeData(data); err != nil {
				return askOutcome{entry: entry, spaceName: prepared.spaceName, templateName: prepared.templateName}, err
			}
			s.dataRevision++
		}
		historyRecorded = effectiveHistory(space, data.Settings.History).Enabled
		if err := s.recordHistory(data, &entry, prepared.images); err != nil {
			return askOutcome{entry: entry, spaceName: prepared.spaceName, templateName: prepared.templateName}, err
		}
	}
	outcome := askOutcome{
		entry:           entry,
		spaceName:       prepared.spaceName,
		templateName:    prepared.templateName,
		historyRecorded: historyRecorded,
	}
	if callErr != nil {
		return outcome, callErr
	}
	return outcome, nil
}

func buildMessages(systemPrompt, input string, images []DraftImage) []map[string]any {
	messages := []map[string]any{}
	if strings.TrimSpace(systemPrompt) != "" {
		messages = append(messages, map[string]any{"role": "system", "content": systemPrompt})
	}
	if len(images) == 0 {
		return append(messages, map[string]any{"role": "user", "content": input})
	}
	parts := []map[string]any{}
	if input != "" {
		parts = append(parts, map[string]any{"type": "text", "text": input})
	}
	for _, img := range images {
		parts = append(parts, map[string]any{"type": "image_url", "image_url": map[string]any{"url": img.DataURL}})
	}
	return append(messages, map[string]any{"role": "user", "content": parts})
}

func classifyHTTPFailure(parentCtx, reqCtx context.Context, err error, timeout time.Duration) error {
	if errors.Is(err, context.Canceled) || errors.Is(parentCtx.Err(), context.Canceled) {
		return context.Canceled
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
		if errors.Is(parentCtx.Err(), context.DeadlineExceeded) {
			return wrapDomainError(errCallerTimeout, "动作执行超出调用方超时上限")
		}
		return wrapDomainError(errModelTimeout, fmt.Sprintf("AI 请求超时（%d 秒）", int(timeout/time.Second)))
	}
	return wrapDomainError(errUpstreamFailed, err.Error())
}

func classifyModelListFailure(parentCtx, reqCtx context.Context, err error, timeout time.Duration) error {
	if errors.Is(err, context.Canceled) || errors.Is(parentCtx.Err(), context.Canceled) {
		return context.Canceled
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("模型服务请求超时（%d 秒）", int(timeout/time.Second))
	}
	return err
}

func callChatCompletion(ctx context.Context, p Provider, payload map[string]any, timeoutSettings TimeoutSettings) (string, error) {
	b, _ := json.Marshal(payload)
	timeout := modelRequestTimeout(timeoutSettings)
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return "", classifyHTTPFailure(ctx, reqCtx, err, timeout)
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, trimSlash(p.BaseURL)+"/chat/completions", bytes.NewReader(b))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(p.APIKey))
	res, err := httpClient.Do(req)
	if err != nil {
		return "", classifyHTTPFailure(ctx, reqCtx, err, timeout)
	}
	defer func() { _ = res.Body.Close() }()
	body, readErr := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if readErr != nil {
		return "", classifyHTTPFailure(ctx, reqCtx, readErr, timeout)
	}
	if err := ctx.Err(); err != nil {
		return "", classifyHTTPFailure(ctx, reqCtx, err, timeout)
	}
	if err := reqCtx.Err(); err != nil {
		return "", classifyHTTPFailure(ctx, reqCtx, err, timeout)
	}
	var raw map[string]any
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		_ = json.Unmarshal(body, &raw)
		return "", wrapDomainError(errUpstreamFailed, fmt.Sprintf("AI HTTP %d: %s", res.StatusCode, errorFromBody(raw, body)))
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return "", wrapDomainError(errUpstreamFailed, fmt.Sprintf("AI 响应不是有效 JSON: %v", err))
	}
	return extractChatCompletionText(raw)
}

func extractChatCompletionText(raw map[string]any) (string, error) {
	choices, _ := raw["choices"].([]any)
	if len(choices) == 0 {
		return "", wrapDomainError(errUpstreamFailed, "响应为空（choices 不存在）")
	}
	choice, _ := choices[0].(map[string]any)
	if msg, _ := choice["message"].(map[string]any); msg != nil {
		if text, _ := msg["content"].(string); text != "" {
			return text, nil
		}
	}
	if text, _ := choice["text"].(string); text != "" {
		return text, nil
	}
	return "", wrapDomainError(errUpstreamFailed, "响应为空（choices[0].message.content 不存在）")
}

func validateImages(images []DraftImage, maxCount int, maxMB float64) error {
	if maxCount <= 0 {
		maxCount = defaultMaxCount
	}
	if maxMB <= 0 {
		maxMB = defaultMaxMB
	}
	if len(images) > maxCount {
		return fmt.Errorf("最多 %d 张图片", maxCount)
	}
	maxBytes := int64(maxMB * 1024 * 1024)
	for _, img := range images {
		if !strings.HasPrefix(img.Type, "image/") {
			return fmt.Errorf("%s 不是图片", firstNonEmpty(img.Name, "文件"))
		}
		if img.Size > maxBytes {
			return fmt.Errorf("%s 超过 %.1f MB", firstNonEmpty(img.Name, "图片"), maxMB)
		}
		if !strings.HasPrefix(img.DataURL, "data:image/") {
			return fmt.Errorf("%s 缺少合法 data URL", firstNonEmpty(img.Name, "图片"))
		}
		comma := strings.IndexByte(img.DataURL, ',')
		if comma < 0 {
			return fmt.Errorf("%s data URL 无效", firstNonEmpty(img.Name, "图片"))
		}
		if _, err := base64.StdEncoding.DecodeString(img.DataURL[comma+1:]); err != nil {
			return fmt.Errorf("%s data URL 不是合法 base64", firstNonEmpty(img.Name, "图片"))
		}
	}
	return nil
}

func requireProvider(p Provider, requireKey bool) error {
	if !strings.HasPrefix(p.BaseURL, "http://") && !strings.HasPrefix(p.BaseURL, "https://") {
		return errors.New("未配置 Base URL")
	}
	if requireKey && strings.TrimSpace(p.APIKey) == "" {
		return errors.New("未配置 API Key")
	}
	if !requireKey && strings.TrimSpace(p.APIKey) == "" {
		return errors.New("未配置 API Key")
	}
	return nil
}

func providerIndex(data AppData, id string) int {
	for i, p := range data.Settings.Providers {
		if p.ID == id {
			return i
		}
	}
	return -1
}
func findSpaceExact(data AppData, id string) (Space, int) {
	if id == "" {
		return Space{}, -1
	}
	for i, s := range data.Spaces {
		if s.ID == id {
			return s, i
		}
	}
	return Space{}, -1
}

func findSpace(data AppData, id string) (Space, int) {
	if s, i := findSpaceExact(data, id); i >= 0 {
		return s, i
	}
	if len(data.Spaces) > 0 && id == "" {
		return data.Spaces[0], 0
	}
	return Space{}, -1
}

func findTemplateExact(space Space, id string) Template {
	if id == "" {
		return Template{}
	}
	for _, t := range space.Templates {
		if t.ID == id {
			return t
		}
	}
	return Template{}
}

func findTemplate(space Space, id string) Template {
	if t := findTemplateExact(space, id); t.ID != "" {
		return t
	}
	if len(space.Templates) > 0 && id == "" {
		return space.Templates[0]
	}
	return Template{}
}
func errorFromBody(raw map[string]any, body []byte) string {
	if e, _ := raw["error"].(map[string]any); e != nil {
		if m, _ := e["message"].(string); m != "" {
			return m
		}
	}
	return string(body)
}
