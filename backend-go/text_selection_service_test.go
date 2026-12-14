package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

const testTextSelectionToken = "ai-once-tsa-test-session-token-0123456789abcdef"

type textSelectionTestEnv struct {
	svc        *service
	handler    http.Handler
	spaceA     Space
	spaceB     Space
	providerID string
}

func newTextSelectionTestEnv(t *testing.T) *textSelectionTestEnv {
	t.Helper()
	t.Setenv("FW_APP_DATA_DIR", t.TempDir())
	svc, err := newService()
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.ensureReady(); err != nil {
		t.Fatal(err)
	}

	data, err := svc.readData()
	if err != nil {
		t.Fatal(err)
	}
	pid := data.Settings.ActiveProviderID

	spaceA := data.Spaces[0]
	spaceA.Name = "翻译空间"
	spaceA.Templates = []Template{
		{ID: "tpl-en", Name: "译成英文", SystemPrompt: "将用户输入翻译成自然英文。"},
		{ID: "tpl-zh", Name: "译成中文", SystemPrompt: "将用户输入翻译成流畅中文。"},
		{ID: "tpl-polish", Name: "学术润色", SystemPrompt: "以学术风格润色用户输入。"},
	}
	spaceA.ActiveTemplateID = "tpl-en"
	spaceA.DefaultModelByProvider[pid] = "mock-gpt-a"

	spaceB := Space{
		ID:                     "space-code",
		Name:                   "代码审查空间",
		CreatedAt:              time.Now().UnixMilli(),
		UpdatedAt:              time.Now().UnixMilli(),
		DefaultModelByProvider: map[string]string{pid: "mock-gpt-b"},
		ActiveTemplateID:       "tpl-review",
		Templates: []Template{
			{ID: "tpl-review", Name: "代码审查", SystemPrompt: "审查以下代码的缺陷与风险。"},
			{ID: "tpl-explain", Name: "代码解释", SystemPrompt: "逐行解释以下代码。"},
		},
		History: defaultSpaceHistorySettings(),
	}

	data.Spaces = []Space{spaceA, spaceB}
	data, err = svc.saveData(data)
	if err != nil {
		t.Fatal(err)
	}

	return &textSelectionTestEnv{
		svc:        svc,
		handler:    newTextSelectionHTTPHandler(svc, testTextSelectionToken),
		spaceA:     data.Spaces[0],
		spaceB:     data.Spaces[1],
		providerID: pid,
	}
}

func (e *textSelectionTestEnv) configureMockAI(t *testing.T, baseURL string, timeoutSeconds int, historyEnabled bool) {
	t.Helper()
	data, err := e.svc.readData()
	if err != nil {
		t.Fatal(err)
	}
	data.Settings.Providers[0].BaseURL = baseURL + "/v1"
	data.Settings.Providers[0].APIKey = "mock-api-key"
	data.Settings.Timeouts = TimeoutSettings{ModelRequestTimeoutSeconds: timeoutSeconds}
	data.Settings.History = HistorySettings{Enabled: historyEnabled, Limit: 50}
	if _, err := e.svc.saveData(data); err != nil {
		t.Fatal(err)
	}
}

func (e *textSelectionTestEnv) doRequest(
	t *testing.T,
	ctx context.Context,
	method string,
	leafPath string,
	token string,
	body any,
) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			reader = strings.NewReader(v)
		case []byte:
			reader = bytes.NewReader(v)
		default:
			raw, err := json.Marshal(v)
			if err != nil {
				t.Fatal(err)
			}
			reader = bytes.NewReader(raw)
		}
	}
	req := httptest.NewRequest(method, textSelectionBasePath+leafPath, reader).WithContext(ctx)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-FW-Protocol", textSelectionProtocolID)
	req.Header.Set("X-FW-Protocol-Version", textSelectionProtocolVersion)
	rec := httptest.NewRecorder()
	e.handler.ServeHTTP(rec, req)
	return rec
}

func decodeJSONMap(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("expected valid JSON object, err=%v body=%s", err, string(raw))
	}
	return out
}

func assertServiceErrorCode(t *testing.T, rec *httptest.ResponseRecorder, wantStatus int, wantCode string) map[string]any {
	t.Helper()
	if rec.Code != wantStatus {
		t.Fatalf("expected HTTP %d, got %d: %s", wantStatus, rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), testTextSelectionToken) {
		t.Fatalf("response must never leak service bearer token: %s", rec.Body.String())
	}
	doc := decodeJSONMap(t, rec.Body.Bytes())
	errObj, ok := doc["error"].(map[string]any)
	if !ok {
		t.Fatalf("expected error object, got: %s", rec.Body.String())
	}
	if code, _ := errObj["code"].(string); code != wantCode {
		t.Fatalf("expected error.code=%q, got %q (body=%s)", wantCode, code, rec.Body.String())
	}
	if msg, _ := errObj["message"].(string); strings.TrimSpace(msg) == "" {
		t.Fatalf("expected non-empty error.message, got: %s", rec.Body.String())
	}
	return errObj
}

func TestTextSelectionServiceAuthAndTransportGuards(t *testing.T) {
	env := newTextSelectionTestEnv(t)

	// 缺失令牌 -> 401 UNAUTHORIZED
	rec := env.doRequest(t, context.Background(), http.MethodGet, "/actions", "", nil)
	assertServiceErrorCode(t, rec, http.StatusUnauthorized, "UNAUTHORIZED")

	// 错误令牌 -> 401 UNAUTHORIZED
	rec = env.doRequest(t, context.Background(), http.MethodGet, "/actions", "wrong-token", nil)
	assertServiceErrorCode(t, rec, http.StatusUnauthorized, "UNAUTHORIZED")

	// 非 Bearer 前缀 -> 401 UNAUTHORIZED
	req := httptest.NewRequest(http.MethodGet, textSelectionBasePath+"/actions", nil)
	req.Header.Set("Authorization", "Basic "+testTextSelectionToken)
	rec = httptest.NewRecorder()
	env.handler.ServeHTTP(rec, req)
	assertServiceErrorCode(t, rec, http.StatusUnauthorized, "UNAUTHORIZED")

	// 未知路径 -> 404 INVALID_REQUEST
	rec = env.doRequest(t, context.Background(), http.MethodGet, "/unknown", testTextSelectionToken, nil)
	assertServiceErrorCode(t, rec, http.StatusNotFound, "INVALID_REQUEST")

	// 错误方法 -> 405 INVALID_REQUEST
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/actions", testTextSelectionToken, `{}`)
	assertServiceErrorCode(t, rec, http.StatusMethodNotAllowed, "INVALID_REQUEST")
	rec = env.doRequest(t, context.Background(), http.MethodGet, "/options", testTextSelectionToken, nil)
	assertServiceErrorCode(t, rec, http.StatusMethodNotAllowed, "INVALID_REQUEST")
	rec = env.doRequest(t, context.Background(), http.MethodGet, "/execute", testTextSelectionToken, nil)
	assertServiceErrorCode(t, rec, http.StatusMethodNotAllowed, "INVALID_REQUEST")

	// 损坏 JSON -> 400 INVALID_REQUEST
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, "{bad json")
	assertServiceErrorCode(t, rec, http.StatusBadRequest, "INVALID_REQUEST")

	// 超大请求体 -> 413 INVALID_REQUEST
	oversized := bytes.Repeat([]byte("a"), maxServiceRequestBodyBytes+32)
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, oversized)
	assertServiceErrorCode(t, rec, http.StatusRequestEntityTooLarge, "INVALID_REQUEST")
}

func TestStartTextSelectionServiceIsolationAndEphemeralToken(t *testing.T) {
	env := newTextSelectionTestEnv(t)

	running1, err := startTextSelectionService(env.svc)
	if err != nil {
		t.Fatal(err)
	}
	defer running1.close()

	running2, err := startTextSelectionService(env.svc)
	if err != nil {
		t.Fatal(err)
	}
	defer running2.close()

	if running1.connection.Transport != "http" {
		t.Fatalf("unexpected transport: %q", running1.connection.Transport)
	}
	if !strings.HasPrefix(running1.connection.BaseURL, "http://127.0.0.1:") ||
		!strings.HasSuffix(running1.connection.BaseURL, textSelectionBasePath) {
		t.Fatalf("unexpected baseUrl: %q", running1.connection.BaseURL)
	}
	if running1.connection.Auth.Type != "bearer" || !strings.HasPrefix(running1.connection.Auth.Token, "ai-once-tsa-") {
		t.Fatalf("unexpected auth config: %#v", running1.connection.Auth)
	}
	if len(running1.connection.Auth.Token) < len("ai-once-tsa-")+64 {
		t.Fatalf("token entropy too short: len=%d", len(running1.connection.Auth.Token))
	}
	if running1.connection.Auth.Token == running2.connection.Auth.Token {
		t.Fatal("each started service instance must generate a unique session token")
	}
}

func TestTextSelectionActionsManifestAndOutputSchema(t *testing.T) {
	env := newTextSelectionTestEnv(t)

	rec := env.doRequest(t, context.Background(), http.MethodGet, "/actions", testTextSelectionToken, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp textSelectionActionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Protocol != textSelectionProtocolID || resp.Version != textSelectionProtocolVersion {
		t.Fatalf("unexpected protocol/version: %+v", resp)
	}
	if len(resp.Actions) != 1 {
		t.Fatalf("expected 1 action, got %d", len(resp.Actions))
	}
	action := resp.Actions[0]
	if action.ID != textSelectionActionAskOnce || action.SelectionParam != "input" {
		t.Fatalf("unexpected action header: %+v", action)
	}
	if len(action.Parameters) != 3 {
		t.Fatalf("expected 3 parameters, got %d", len(action.Parameters))
	}

	byName := map[string]textSelectionParameterDescriptor{}
	for _, p := range action.Parameters {
		byName[p.Name] = p
	}

	inputParam := byName["input"]
	if inputParam.Type != "string" || !inputParam.Required || inputParam.ValueSource == nil || inputParam.ValueSource.Kind != "free" {
		t.Fatalf("unexpected input parameter: %+v", inputParam)
	}

	spaceParam := byName["spaceId"]
	if spaceParam.Type != "string" || !spaceParam.Required || spaceParam.ValueSource == nil ||
		spaceParam.ValueSource.Kind != "dynamic" || len(spaceParam.ValueSource.DependsOn) != 0 ||
		!spaceParam.ValueSource.SupportsSearch || !spaceParam.ValueSource.SupportsPagination {
		t.Fatalf("unexpected spaceId parameter: %+v", spaceParam)
	}

	tplParam := byName["templateId"]
	if tplParam.Type != "string" || !tplParam.Required || tplParam.ValueSource == nil ||
		tplParam.ValueSource.Kind != "dynamic" || len(tplParam.ValueSource.DependsOn) != 1 ||
		tplParam.ValueSource.DependsOn[0] != "spaceId" ||
		!tplParam.ValueSource.SupportsSearch || !tplParam.ValueSource.SupportsPagination {
		t.Fatalf("unexpected templateId parameter: %+v", tplParam)
	}

	if action.Output == nil || !action.Output.HasData || !action.Output.TextOptional {
		t.Fatalf("unexpected output descriptor: %+v", action.Output)
	}
	schema := action.Output.Schema
	if schema == nil || schema["type"] != "object" {
		t.Fatalf("output.schema must be object schema: %#v", schema)
	}
	if schema["additionalProperties"] != false {
		t.Fatalf("output.schema should forbid undeclared properties: %#v", schema)
	}
	props, ok := schema["properties"].(map[string]any)
	if !ok || len(props) == 0 {
		t.Fatalf("output.schema must declare properties: %#v", schema)
	}
	for _, requiredField := range []string{"spaceId", "spaceName", "templateId", "templateName", "providerId", "model", "historyRecorded", "createdAt"} {
		if _, exists := props[requiredField]; !exists {
			t.Fatalf("output.schema missing property %q", requiredField)
		}
	}
}

func TestTextSelectionDynamicOptionsDependencySearchAndPagination(t *testing.T) {
	env := newTextSelectionTestEnv(t)

	// 未知动作 -> 404 ACTION_NOT_FOUND
	rec := env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  "unknown-action",
		"parameter": "spaceId",
		"arguments": map[string]any{},
	})
	assertServiceErrorCode(t, rec, http.StatusNotFound, "ACTION_NOT_FOUND")

	// 未知参数 -> 404 PARAMETER_NOT_FOUND
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "unknownParam",
		"arguments": map[string]any{},
	})
	assertServiceErrorCode(t, rec, http.StatusNotFound, "PARAMETER_NOT_FOUND")

	// 非动态参数 input -> 400 OPTIONS_NOT_DYNAMIC
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "input",
		"arguments": map[string]any{},
	})
	assertServiceErrorCode(t, rec, http.StatusBadRequest, "OPTIONS_NOT_DYNAMIC")

	// 查询 spaceId 全量 + 分页 + 搜索
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "spaceId",
		"arguments": map[string]any{},
		"limit":     1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for spaceId page 1, got %d: %s", rec.Code, rec.Body.String())
	}
	var page1 textSelectionOptionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &page1); err != nil {
		t.Fatal(err)
	}
	if len(page1.Options) != 1 || page1.Options[0].Value != env.spaceA.ID || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("unexpected spaceId page 1: %+v", page1)
	}

	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "spaceId",
		"arguments": map[string]any{},
		"cursor":    *page1.NextCursor,
		"limit":     1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for spaceId page 2, got %d: %s", rec.Code, rec.Body.String())
	}
	var page2 textSelectionOptionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &page2); err != nil {
		t.Fatal(err)
	}
	if len(page2.Options) != 1 || page2.Options[0].Value != env.spaceB.ID || page2.HasMore || page2.NextCursor != nil {
		t.Fatalf("unexpected spaceId page 2: %+v", page2)
	}

	// 搜索 spaceId
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "spaceId",
		"arguments": map[string]any{},
		"search":    "CODE",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for spaceId search, got %d: %s", rec.Code, rec.Body.String())
	}
	var searchedSpaces textSelectionOptionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &searchedSpaces); err != nil {
		t.Fatal(err)
	}
	if len(searchedSpaces.Options) != 1 || searchedSpaces.Options[0].Value != env.spaceB.ID {
		t.Fatalf("unexpected searched spaces: %+v", searchedSpaces)
	}

	// 查询 templateId：缺少 spaceId / 空字符串 -> 400 MISSING_DEPENDENCY
	for _, args := range []map[string]any{
		{},
		{"spaceId": nil},
		{"spaceId": "   "},
	} {
		rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
			"actionId":  textSelectionActionAskOnce,
			"parameter": "templateId",
			"arguments": args,
		})
		assertServiceErrorCode(t, rec, http.StatusBadRequest, "MISSING_DEPENDENCY")
	}

	// templateId：非字符串 spaceId -> 400 INVALID_ARGUMENT
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "templateId",
		"arguments": map[string]any{"spaceId": 123},
	})
	assertServiceErrorCode(t, rec, http.StatusBadRequest, "INVALID_ARGUMENT")

	// templateId：不存在的 spaceId -> 404 SPACE_NOT_FOUND（严禁回退到默认空间）
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "templateId",
		"arguments": map[string]any{"spaceId": "space-missing"},
	})
	assertServiceErrorCode(t, rec, http.StatusNotFound, "SPACE_NOT_FOUND")

	// templateId：按 spaceA 严格隔离 + 搜索 + 分页
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "templateId",
		"arguments": map[string]any{"spaceId": env.spaceA.ID},
		"search":    "译成",
		"limit":     1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for templateId page 1, got %d: %s", rec.Code, rec.Body.String())
	}
	var tplPage1 textSelectionOptionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &tplPage1); err != nil {
		t.Fatal(err)
	}
	if len(tplPage1.Options) != 1 || tplPage1.Options[0].Value != "tpl-en" || !tplPage1.HasMore || tplPage1.NextCursor == nil {
		t.Fatalf("unexpected templateId page 1: %+v", tplPage1)
	}

	rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "templateId",
		"arguments": map[string]any{"spaceId": env.spaceA.ID},
		"search":    "译成",
		"cursor":    *tplPage1.NextCursor,
		"limit":     1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for templateId page 2, got %d: %s", rec.Code, rec.Body.String())
	}
	var tplPage2 textSelectionOptionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &tplPage2); err != nil {
		t.Fatal(err)
	}
	if len(tplPage2.Options) != 1 || tplPage2.Options[0].Value != "tpl-zh" || tplPage2.HasMore || tplPage2.NextCursor != nil {
		t.Fatalf("unexpected templateId page 2: %+v", tplPage2)
	}

	// 非法 cursor 与 limit -> 400 INVALID_ARGUMENT
	for _, bad := range []map[string]any{
		{"actionId": textSelectionActionAskOnce, "parameter": "spaceId", "arguments": map[string]any{}, "cursor": "bad-cursor"},
		{"actionId": textSelectionActionAskOnce, "parameter": "spaceId", "arguments": map[string]any{}, "cursor": "offset:-1"},
		{"actionId": textSelectionActionAskOnce, "parameter": "spaceId", "arguments": map[string]any{}, "limit": 0},
		{"actionId": textSelectionActionAskOnce, "parameter": "spaceId", "arguments": map[string]any{}, "limit": 999},
	} {
		rec = env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, bad)
		assertServiceErrorCode(t, rec, http.StatusBadRequest, "INVALID_ARGUMENT")
	}
}

func TestTextSelectionExecuteValidationAndCrossSpaceRejection(t *testing.T) {
	env := newTextSelectionTestEnv(t)

	// 未知动作 -> 404 ACTION_NOT_FOUND
	rec := env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
		"actionId":  "unknown",
		"arguments": map[string]any{},
	})
	assertServiceErrorCode(t, rec, http.StatusNotFound, "ACTION_NOT_FOUND")

	// 缺少或非法的必填参数 -> 400 INVALID_ARGUMENT
	invalidCases := []map[string]any{
		{"actionId": textSelectionActionAskOnce},
		{"actionId": textSelectionActionAskOnce, "arguments": map[string]any{"input": "  ", "spaceId": env.spaceA.ID, "templateId": "tpl-en"}},
		{"actionId": textSelectionActionAskOnce, "arguments": map[string]any{"input": 123, "spaceId": env.spaceA.ID, "templateId": "tpl-en"}},
		{"actionId": textSelectionActionAskOnce, "arguments": map[string]any{"input": "hi", "spaceId": "", "templateId": "tpl-en"}},
		{"actionId": textSelectionActionAskOnce, "arguments": map[string]any{"input": "hi", "spaceId": env.spaceA.ID, "templateId": ""}},
	}
	for _, payload := range invalidCases {
		rec = env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, payload)
		assertServiceErrorCode(t, rec, http.StatusBadRequest, "INVALID_ARGUMENT")
	}

	// 非法 timeoutMs -> 400 INVALID_ARGUMENT
	for _, rawTimeout := range []string{"0", "-5", "1.5", `"200"`, "999999999999999999999"} {
		body := fmt.Sprintf(
			`{"actionId":"ask-once","arguments":{"input":"hi","spaceId":%q,"templateId":"tpl-en"},"timeoutMs":%s}`,
			env.spaceA.ID,
			rawTimeout,
		)
		rec = env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, body)
		assertServiceErrorCode(t, rec, http.StatusBadRequest, "INVALID_ARGUMENT")
	}

	// 不存在的 spaceId -> 404 SPACE_NOT_FOUND（严禁回退）
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
		"actionId": textSelectionActionAskOnce,
		"arguments": map[string]any{
			"input":      "hello",
			"spaceId":    "space-does-not-exist",
			"templateId": "tpl-en",
		},
	})
	assertServiceErrorCode(t, rec, http.StatusNotFound, "SPACE_NOT_FOUND")

	// 跨空间旧 templateId（属于 spaceA 的 tpl-en 传给 spaceB）-> 404 TEMPLATE_NOT_FOUND（严禁回退 spaceB 默认模板）
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
		"actionId": textSelectionActionAskOnce,
		"arguments": map[string]any{
			"input":      "hello",
			"spaceId":    env.spaceB.ID,
			"templateId": "tpl-en",
		},
	})
	errObj := assertServiceErrorCode(t, rec, http.StatusNotFound, "TEMPLATE_NOT_FOUND")
	fields, _ := errObj["fields"].(map[string]any)
	if strings.TrimSpace(fmt.Sprint(fields["templateId"])) == "" {
		t.Fatalf("expected fields.templateId on cross-space rejection: %#v", errObj)
	}

	// 供应商未配置 APIKey -> 503 SERVICE_UNAVAILABLE（绝不能返回 401 误导消费方驱逐连接）
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
		"actionId": textSelectionActionAskOnce,
		"arguments": map[string]any{
			"input":      "hello",
			"spaceId":    env.spaceA.ID,
			"templateId": "tpl-en",
		},
	})
	assertServiceErrorCode(t, rec, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE")
}

func TestTextSelectionExecuteSuccessAndOutputSchemaConformance(t *testing.T) {
	env := newTextSelectionTestEnv(t)

	var captured map[string]any
	aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
			t.Errorf("decode mock AI payload: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"Translated: Hello world"}}]}`))
	}))
	defer aiServer.Close()

	manifest := textSelectionActionsManifest()
	schema := manifest.Actions[0].Output.Schema
	schemaProps := schema["properties"].(map[string]any)
	schemaRequired := schema["required"].([]string)

	// 1. 开启历史记录执行
	env.configureMockAI(t, aiServer.URL, 30, true)
	rec := env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
		"actionId": textSelectionActionAskOnce,
		"arguments": map[string]any{
			"input":      "你好世界",
			"spaceId":    env.spaceA.ID,
			"templateId": "tpl-en",
		},
		"requestId": "req-test-1",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	// 验证发往模拟模型的精确模型与系统提示词
	if captured["model"] != "mock-gpt-a" {
		t.Fatalf("expected model mock-gpt-a, got %v", captured["model"])
	}
	msgs := captured["messages"].([]any)
	if len(msgs) != 2 || msgs[0].(map[string]any)["content"] != "将用户输入翻译成自然英文。" || msgs[1].(map[string]any)["content"] != "你好世界" {
		t.Fatalf("unexpected model messages: %#v", msgs)
	}

	doc := decodeJSONMap(t, rec.Body.Bytes())
	if doc["status"] != "completed" || doc["text"] != "Translated: Hello world" {
		t.Fatalf("unexpected execute response: %#v", doc)
	}
	dataObj, ok := doc["data"].(map[string]any)
	if !ok {
		t.Fatalf("expected data object: %#v", doc)
	}
	assertDataMatchesOutputSchema(t, dataObj, schemaProps, schemaRequired)
	if dataObj["historyRecorded"] != true {
		t.Fatalf("expected historyRecorded=true, got %#v", dataObj)
	}
	historyID, _ := dataObj["historyId"].(string)
	if strings.TrimSpace(historyID) == "" {
		t.Fatalf("expected non-empty historyId when history enabled: %#v", dataObj)
	}
	historyDoc, err := env.svc.readHistoryRaw()
	if err != nil {
		t.Fatal(err)
	}
	if len(historyDoc.Items) != 1 || historyDoc.Items[0].ID != historyID {
		t.Fatalf("expected recorded history item %q, got %#v", historyID, historyDoc.Items)
	}

	// 2. 关闭历史记录执行：historyRecorded=false 且不伪造 historyId
	env.configureMockAI(t, aiServer.URL, 30, false)
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
		"actionId": textSelectionActionAskOnce,
		"arguments": map[string]any{
			"input":      "func main() {}",
			"spaceId":    env.spaceB.ID,
			"templateId": "tpl-explain",
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	doc = decodeJSONMap(t, rec.Body.Bytes())
	dataObj = doc["data"].(map[string]any)
	assertDataMatchesOutputSchema(t, dataObj, schemaProps, schemaRequired)
	if dataObj["historyRecorded"] != false {
		t.Fatalf("expected historyRecorded=false, got %#v", dataObj)
	}
	if _, hasID := dataObj["historyId"]; hasID {
		t.Fatalf("historyId must be omitted when history is disabled: %#v", dataObj)
	}
}

func assertDataMatchesOutputSchema(t *testing.T, dataObj map[string]any, props map[string]any, required []string) {
	t.Helper()
	for _, key := range required {
		if _, exists := dataObj[key]; !exists {
			t.Fatalf("data missing required schema field %q: %#v", key, dataObj)
		}
	}
	for key, val := range dataObj {
		propRaw, declared := props[key]
		if !declared {
			t.Fatalf("data contains undeclared field %q (additionalProperties=false): %#v", key, dataObj)
		}
		prop := propRaw.(map[string]any)
		switch prop["type"] {
		case "string":
			if _, ok := val.(string); !ok {
				t.Fatalf("field %q expected string, got %T", key, val)
			}
		case "boolean":
			if _, ok := val.(bool); !ok {
				t.Fatalf("field %q expected bool, got %T", key, val)
			}
		}
	}
}

func TestTextSelectionExecuteLongRunningAndConcurrentOptions(t *testing.T) {
	env := newTextSelectionTestEnv(t)

	aiEntered := make(chan struct{})
	releaseAI := make(chan struct{})
	var enteredOnce sync.Once
	aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		enteredOnce.Do(func() { close(aiEntered) })
		select {
		case <-releaseAI:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"long-running-ok"}}]}`))
	}))
	defer aiServer.Close()
	env.configureMockAI(t, aiServer.URL, 30, true)

	running, err := startTextSelectionService(env.svc)
	if err != nil {
		t.Fatal(err)
	}
	defer running.close()

	type execHTTPResult struct {
		status int
		body   []byte
	}
	execDone := make(chan execHTTPResult, 1)
	execErr := make(chan error, 1)
	started := time.Now()
	go func() {
		body, _ := json.Marshal(map[string]any{
			"actionId": textSelectionActionAskOnce,
			"arguments": map[string]any{
				"input":      "请慢慢回答",
				"spaceId":    env.spaceA.ID,
				"templateId": "tpl-en",
			},
		})
		req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, running.connection.BaseURL+"/execute", bytes.NewReader(body))
		if err != nil {
			execErr <- err
			return
		}
		req.Header.Set("Authorization", "Bearer "+running.connection.Auth.Token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := (&http.Client{}).Do(req)
		if err != nil {
			execErr <- err
			return
		}
		defer func() { _ = resp.Body.Close() }()
		raw, _ := io.ReadAll(resp.Body)
		execDone <- execHTTPResult{status: resp.StatusCode, body: raw}
	}()

	select {
	case <-aiEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("mock AI server never received execute request")
	}

	// 长耗时请求在途期间，并发查询 /options 必须立刻完成，不被 svc.mu 阻塞。
	optStart := time.Now()
	optRec := env.doRequest(t, context.Background(), http.MethodPost, "/options", testTextSelectionToken, map[string]any{
		"actionId":  textSelectionActionAskOnce,
		"parameter": "spaceId",
		"arguments": map[string]any{},
	})
	if optRec.Code != http.StatusOK {
		t.Fatalf("concurrent /options failed: %d %s", optRec.Code, optRec.Body.String())
	}
	if time.Since(optStart) > 300*time.Millisecond {
		t.Fatalf("concurrent /options was blocked by in-flight execute: %v", time.Since(optStart))
	}

	// 等待超过宿主 3 秒连接上限，确认业务直连不受 3 秒限制。
	timer := time.NewTimer(3200 * time.Millisecond)
	<-timer.C
	close(releaseAI)

	select {
	case err := <-execErr:
		t.Fatalf("long-running execute failed: %v", err)
	case resp := <-execDone:
		if resp.status != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", resp.status, string(resp.body))
		}
		doc := decodeJSONMap(t, resp.body)
		if doc["text"] != "long-running-ok" {
			t.Fatalf("unexpected long-running output: %#v", doc)
		}
		if time.Since(started) < 3*time.Second {
			t.Fatalf("expected duration > 3s, got %v", time.Since(started))
		}
	case <-time.After(3 * time.Second):
		t.Fatal("long-running execute did not finish after release")
	}
}

func TestTextSelectionExecuteTimeoutsAndCancellationWithoutHistory(t *testing.T) {
	t.Run("caller timeoutMs budget returns 504 TIMEOUT promptly", func(t *testing.T) {
		env := newTextSelectionTestEnv(t)
		upstreamCancelled := make(chan struct{}, 1)
		aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			select {
			case <-r.Context().Done():
				upstreamCancelled <- struct{}{}
			case <-time.After(3 * time.Second):
			}
		}))
		defer aiServer.Close()
		env.configureMockAI(t, aiServer.URL, 30, true)

		started := time.Now()
		rec := env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
			"actionId": textSelectionActionAskOnce,
			"arguments": map[string]any{
				"input":      "slow",
				"spaceId":    env.spaceA.ID,
				"templateId": "tpl-en",
			},
			"timeoutMs": 200,
		})
		elapsed := time.Since(started)
		assertServiceErrorCode(t, rec, http.StatusGatewayTimeout, "TIMEOUT")
		if elapsed < 150*time.Millisecond || elapsed > time.Second {
			t.Fatalf("caller timeoutMs not enforced promptly: %v", elapsed)
		}
		select {
		case <-upstreamCancelled:
		case <-time.After(500 * time.Millisecond):
			t.Fatal("upstream AI request was not cancelled on timeoutMs")
		}
	})

	t.Run("configured model timeout returns 504 TIMEOUT", func(t *testing.T) {
		env := newTextSelectionTestEnv(t)
		aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			select {
			case <-r.Context().Done():
			case <-time.After(3 * time.Second):
			}
		}))
		defer aiServer.Close()
		env.configureMockAI(t, aiServer.URL, 1, true)

		started := time.Now()
		rec := env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
			"actionId": textSelectionActionAskOnce,
			"arguments": map[string]any{
				"input":      "slow",
				"spaceId":    env.spaceA.ID,
				"templateId": "tpl-en",
			},
		})
		assertServiceErrorCode(t, rec, http.StatusGatewayTimeout, "TIMEOUT")
		if time.Since(started) > 2500*time.Millisecond {
			t.Fatalf("model timeout took too long: %v", time.Since(started))
		}
	})

	t.Run("HTTP client disconnect cancels upstream AI call without recording history", func(t *testing.T) {
		env := newTextSelectionTestEnv(t)
		aiStarted := make(chan struct{})
		aiCancelled := make(chan time.Time, 1)
		var once sync.Once
		aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			once.Do(func() { close(aiStarted) })
			select {
			case <-r.Context().Done():
				aiCancelled <- time.Now()
			case <-time.After(3 * time.Second):
			}
		}))
		defer aiServer.Close()
		env.configureMockAI(t, aiServer.URL, 30, true)

		running, err := startTextSelectionService(env.svc)
		if err != nil {
			t.Fatal(err)
		}
		defer running.close()

		reqCtx, cancel := context.WithCancel(context.Background())
		defer cancel()

		body, _ := json.Marshal(map[string]any{
			"actionId": textSelectionActionAskOnce,
			"arguments": map[string]any{
				"input":      "cancel me",
				"spaceId":    env.spaceA.ID,
				"templateId": "tpl-en",
			},
		})
		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, running.connection.BaseURL+"/execute", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+running.connection.Auth.Token)
		req.Header.Set("Content-Type", "application/json")

		clientDone := make(chan error, 1)
		go func() {
			resp, err := (&http.Client{}).Do(req)
			if err == nil {
				_ = resp.Body.Close()
			}
			clientDone <- err
		}()

		select {
		case <-aiStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("mock AI server never received request")
		}

		cancelledAt := time.Now()
		cancel()

		select {
		case observedAt := <-aiCancelled:
			if observedAt.Sub(cancelledAt) > 500*time.Millisecond {
				t.Fatalf("mock AI observed cancellation too late: %v", observedAt.Sub(cancelledAt))
			}
		case <-time.After(800 * time.Millisecond):
			t.Fatal("mock AI did not observe cancellation within 800ms")
		}

		select {
		case <-clientDone:
		case <-time.After(time.Second):
			t.Fatal("cancelled HTTP client call did not return")
		}

		historyDoc, err := env.svc.readHistoryRaw()
		if err != nil {
			t.Fatal(err)
		}
		if len(historyDoc.Items) != 0 {
			t.Fatalf("cancelled execution must not write history: %#v", historyDoc.Items)
		}
	})
}

func TestTextSelectionExecuteUpstreamErrorDoesNotBreakSubsequentCalls(t *testing.T) {
	env := newTextSelectionTestEnv(t)
	var mu sync.Mutex
	failNext := true
	aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		shouldFail := failNext
		failNext = false
		mu.Unlock()
		if shouldFail {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":{"message":"模拟模型服务暂时异常"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"recovered-answer"}}]}`))
	}))
	defer aiServer.Close()
	env.configureMockAI(t, aiServer.URL, 30, true)

	// 第一次上游报错 -> 502 UPSTREAM_FAILED（绝非 401，不触发消费方驱逐连接）
	rec := env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
		"actionId": textSelectionActionAskOnce,
		"arguments": map[string]any{
			"input":      "first",
			"spaceId":    env.spaceA.ID,
			"templateId": "tpl-en",
		},
	})
	assertServiceErrorCode(t, rec, http.StatusBadGateway, "UPSTREAM_FAILED")

	// 第二次上游恢复 -> 200 completed
	rec = env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
		"actionId": textSelectionActionAskOnce,
		"arguments": map[string]any{
			"input":      "second",
			"spaceId":    env.spaceA.ID,
			"templateId": "tpl-en",
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected recovery 200, got %d: %s", rec.Code, rec.Body.String())
	}
	doc := decodeJSONMap(t, rec.Body.Bytes())
	if doc["text"] != "recovered-answer" {
		t.Fatalf("unexpected recovered output: %#v", doc)
	}
}

func TestTextSelectionMidBodyCancelWritesNoHistory(t *testing.T) {
	env := newTextSelectionTestEnv(t)
	partialSent := make(chan struct{})
	upstreamCancelled := make(chan struct{}, 1)
	var once sync.Once
	aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"partial-chunk`))
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		once.Do(func() { close(partialSent) })
		select {
		case <-r.Context().Done():
			upstreamCancelled <- struct{}{}
		case <-time.After(3 * time.Second):
		}
	}))
	defer aiServer.Close()
	env.configureMockAI(t, aiServer.URL, 30, true)

	handlerDone := make(chan struct{}, 1)
	baseHandler := newTextSelectionHTTPHandler(env.svc, testTextSelectionToken)
	wrappedServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			select {
			case handlerDone <- struct{}{}:
			default:
			}
		}()
		baseHandler.ServeHTTP(w, r)
	}))
	defer wrappedServer.Close()

	reqCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	body, _ := json.Marshal(map[string]any{
		"actionId": textSelectionActionAskOnce,
		"arguments": map[string]any{
			"input":      "mid-body cancel",
			"spaceId":    env.spaceA.ID,
			"templateId": "tpl-en",
		},
	})
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, wrappedServer.URL+textSelectionBasePath+"/execute", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testTextSelectionToken)
	req.Header.Set("Content-Type", "application/json")

	clientDone := make(chan error, 1)
	go func() {
		resp, err := (&http.Client{}).Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}
		clientDone <- err
	}()

	select {
	case <-partialSent:
	case <-time.After(2 * time.Second):
		t.Fatal("mock AI did not flush headers and partial body")
	}

	cancel()

	select {
	case <-upstreamCancelled:
	case <-time.After(800 * time.Millisecond):
		t.Fatal("mock AI did not observe cancellation during mid-body streaming")
	}
	select {
	case <-clientDone:
	case <-time.After(time.Second):
		t.Fatal("cancelled client request did not return")
	}
	select {
	case <-handlerDone:
	case <-time.After(time.Second):
		t.Fatal("server handler did not exit after mid-body cancellation")
	}

	historyDoc, err := env.svc.readHistoryRaw()
	if err != nil {
		t.Fatal(err)
	}
	if len(historyDoc.Items) != 0 {
		t.Fatalf("mid-body cancelled request must not record error history: %#v", historyDoc.Items)
	}
}

func TestTextSelectionMidBodyTimeoutsAndTruncatedBodyErrors(t *testing.T) {
	newPartialStreamServer := func(t *testing.T) *httptest.Server {
		t.Helper()
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"partial-body`))
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(4 * time.Second):
			}
		}))
	}

	t.Run("caller timeoutMs mid-body returns 504 TIMEOUT", func(t *testing.T) {
		env := newTextSelectionTestEnv(t)
		aiServer := newPartialStreamServer(t)
		defer aiServer.Close()
		env.configureMockAI(t, aiServer.URL, 30, true)

		started := time.Now()
		rec := env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
			"actionId": textSelectionActionAskOnce,
			"arguments": map[string]any{
				"input":      "mid-body caller timeout",
				"spaceId":    env.spaceA.ID,
				"templateId": "tpl-en",
			},
			"timeoutMs": 200,
		})
		assertServiceErrorCode(t, rec, http.StatusGatewayTimeout, "TIMEOUT")
		if elapsed := time.Since(started); elapsed < 150*time.Millisecond || elapsed > time.Second {
			t.Fatalf("mid-body caller timeout not enforced promptly: %v", elapsed)
		}
	})

	t.Run("configured model timeout mid-body returns 504 TIMEOUT", func(t *testing.T) {
		env := newTextSelectionTestEnv(t)
		aiServer := newPartialStreamServer(t)
		defer aiServer.Close()
		env.configureMockAI(t, aiServer.URL, 1, true)

		rec := env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
			"actionId": textSelectionActionAskOnce,
			"arguments": map[string]any{
				"input":      "mid-body model timeout",
				"spaceId":    env.spaceA.ID,
				"templateId": "tpl-en",
			},
		})
		assertServiceErrorCode(t, rec, http.StatusGatewayTimeout, "TIMEOUT")
	})

	t.Run("upstream abrupt EOF mid-body reports read error as 502 UPSTREAM_FAILED", func(t *testing.T) {
		env := newTextSelectionTestEnv(t)
		aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			hj, ok := w.(http.Hijacker)
			if !ok {
				t.Error("response writer does not support hijacking")
				return
			}
			conn, buf, err := hj.Hijack()
			if err != nil {
				t.Errorf("hijack failed: %v", err)
				return
			}
			_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"choices\":[{\"message\":{\"content\":\"cut")
			_ = buf.Flush()
			_ = conn.Close()
		}))
		defer aiServer.Close()
		env.configureMockAI(t, aiServer.URL, 30, true)

		rec := env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
			"actionId": textSelectionActionAskOnce,
			"arguments": map[string]any{
				"input":      "truncated body",
				"spaceId":    env.spaceA.ID,
				"templateId": "tpl-en",
			},
		})
		errObj := assertServiceErrorCode(t, rec, http.StatusBadGateway, "UPSTREAM_FAILED")
		msg, _ := errObj["message"].(string)
		if strings.Contains(msg, "choices 不存在") {
			t.Fatalf("truncated body read error should not be misreported as empty choices: %q", msg)
		}
	})
}

func TestTextSelectionSlowExecuteDoesNotOverwriteUpdatedDefaultModel(t *testing.T) {
	env := newTextSelectionTestEnv(t)

	firstStarted := make(chan string, 1)
	releaseFirst := make(chan struct{})
	var mu sync.Mutex
	seenModels := []string{}
	aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode AI payload: %v", err)
			return
		}
		model, _ := payload["model"].(string)
		mu.Lock()
		seenModels = append(seenModels, model)
		isFirst := len(seenModels) == 1
		mu.Unlock()
		if isFirst {
			firstStarted <- model
			select {
			case <-releaseFirst:
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"choices":[{"message":{"content":"reply-by-%s"}}]}`, model)
	}))
	defer aiServer.Close()
	env.configureMockAI(t, aiServer.URL, 30, true)

	firstRecCh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		firstRecCh <- env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
			"actionId": textSelectionActionAskOnce,
			"arguments": map[string]any{
				"input":      "slow request with model A",
				"spaceId":    env.spaceA.ID,
				"templateId": "tpl-en",
			},
		})
	}()

	select {
	case firstModel := <-firstStarted:
		if firstModel != "mock-gpt-a" {
			t.Fatalf("expected first request to use mock-gpt-a, got %q", firstModel)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("first slow execute did not reach mock AI")
	}

	// 慢请求在途期间，用户把工作空间默认模型修改为 model-b 并保存。
	env.svc.mu.Lock()
	data, err := env.svc.readData()
	if err != nil {
		env.svc.mu.Unlock()
		t.Fatal(err)
	}
	data.Spaces[0].DefaultModelByProvider[env.providerID] = "model-b"
	if _, err := env.svc.saveData(data); err != nil {
		env.svc.mu.Unlock()
		t.Fatal(err)
	}
	env.svc.mu.Unlock()

	close(releaseFirst)

	var firstRec *httptest.ResponseRecorder
	select {
	case firstRec = <-firstRecCh:
	case <-time.After(2 * time.Second):
		t.Fatal("first slow execute did not complete")
	}
	if firstRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for first slow execute, got %d: %s", firstRec.Code, firstRec.Body.String())
	}

	// 慢请求完成后，默认模型必须保持最新保存的 model-b，绝不能被旧请求回滚成 mock-gpt-a。
	afterData, err := env.svc.readData()
	if err != nil {
		t.Fatal(err)
	}
	if got := afterData.Spaces[0].DefaultModelByProvider[env.providerID]; got != "model-b" {
		t.Fatalf("stale slow execute overwrote updated default model: got %q, want %q", got, "model-b")
	}

	// 下一次划词提问必须直接使用新默认模型 model-b。
	secondRec := env.doRequest(t, context.Background(), http.MethodPost, "/execute", testTextSelectionToken, map[string]any{
		"actionId": textSelectionActionAskOnce,
		"arguments": map[string]any{
			"input":      "next request should use model B",
			"spaceId":    env.spaceA.ID,
			"templateId": "tpl-en",
		},
	})
	if secondRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for second execute, got %d: %s", secondRec.Code, secondRec.Body.String())
	}
	secondDoc := decodeJSONMap(t, secondRec.Body.Bytes())
	if secondDoc["text"] != "reply-by-model-b" {
		t.Fatalf("expected second execute to use model-b, got %#v", secondDoc)
	}
}
