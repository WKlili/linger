package composio

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestNotionPagePreservesRichTextRuns(t *testing.T) {
	blocks := json.RawMessage(`{"results":[
		{"type":"paragraph","paragraph":{"rich_text":[{"plain_text":"\u67e5"},{"plain_text":"\u770b","annotations":{"bold":true}},{"plain_text":"  v1"},{"plain_text":".2!"}]}},
		{"type":"code","code":{"rich_text":[{"plain_text":"if ready:"},{"plain_text":"\n    "},{"plain_text":"run()\n"}]}}
	]}`)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(proxyResponse{Status: http.StatusOK, Data: blocks})
	}))
	defer server.Close()
	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	page, err := client.GetNotionPage(t.Context(), "account", NotionResource{ID: "page", Kind: "notion_page"})
	if err != nil {
		t.Fatal(err)
	}
	want := "\u67e5\u770b  v1.2!\n```\nif ready:\n    run()\n```\n"
	if page.Markdown != want {
		t.Fatalf("page Markdown = %q, want %q", page.Markdown, want)
	}
}

func TestNotionPageKeepsToggleLabelsBeforeChildren(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request proxyRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			return
		}
		var blocks json.RawMessage
		switch request.Endpoint {
		case "/v1/blocks/page/children":
			blocks = json.RawMessage(`{"results":[
				{"id":"question","type":"toggle","has_children":true,"toggle":{"rich_text":[{"plain_text":"Ship "},{"plain_text":"v2?"}]}},
				{"id":"next","type":"toggle","toggle":{"rich_text":[{"plain_text":"Next steps"}]}}
			]}`)
		case "/v1/blocks/question/children":
			blocks = json.RawMessage(`{"results":[{"type":"paragraph","paragraph":{"rich_text":[{"plain_text":"Yes."}]}}]}`)
		default:
			t.Errorf("unexpected endpoint %s", request.Endpoint)
			return
		}
		_ = json.NewEncoder(w).Encode(proxyResponse{Status: http.StatusOK, Data: blocks})
	}))
	defer server.Close()
	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	page, err := client.GetNotionPage(t.Context(), "account", NotionResource{ID: "page", Kind: "notion_page"})
	if err != nil {
		t.Fatal(err)
	}
	if want := "Ship v2?\nYes.\nNext steps\n"; page.Markdown != want {
		t.Fatalf("page Markdown = %q, want %q", page.Markdown, want)
	}
}

func TestNotionResourceAndPropertyPreserveRichTextRuns(t *testing.T) {
	for _, wire := range []string{
		`{"id":"db","object":"database","title":[{"plain_text":"  v1"},{"plain_text":".2  "}]}`,
		`{"id":"page","object":"page","properties":{"Name":{"type":"title","title":[{"plain_text":"v1"},{"plain_text":".2"}]}}}`,
	} {
		if resource, ok := parseNotionResource(json.RawMessage(wire)); !ok || resource.Title != "v1.2" {
			t.Errorf("resource = %+v, ok = %v, want title v1.2", resource, ok)
		}
	}
	properties := map[string]json.RawMessage{
		"Status": json.RawMessage(`{"type":"rich_text","rich_text":[{"plain_text":"  in"},{"plain_text":"  "},{"plain_text":"progress"},{"plain_text":"! "}]}`),
		"Empty":  json.RawMessage(`{"type":"rich_text","rich_text":[{"plain_text":" "}]}`),
	}
	if row := notionPropertyValues(properties); len(row) != 1 || row[0] != "Status: in  progress!" {
		t.Errorf("row = %q, want one nonempty property with its original internal spacing", row)
	}
}
