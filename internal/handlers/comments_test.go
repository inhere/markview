package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gookit/goutil/x/assert"
	"github.com/inhere/markview/internal/config"
)

func newCommentTestServer(t *testing.T, files map[string]string) (*ProjectServer, string) {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		full := filepath.Join(dir, filepath.FromSlash(name))
		assert.NoErr(t, os.MkdirAll(filepath.Dir(full), 0o755))
		assert.NoErr(t, os.WriteFile(full, []byte(content), 0o644))
	}
	root, err := NewProjectRoot(dir)
	assert.NoErr(t, err)
	return &ProjectServer{Root: root}, dir
}

func saveCommentRequest(t *testing.T, server *ProjectServer, payload commentSaveRequest) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	body, err := json.Marshal(payload)
	assert.NoErr(t, err)

	req := httptest.NewRequest(http.MethodPost, "/api/comments", strings.NewReader(string(body)))
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set(commentActionHeader, commentActionValue)
	rec := httptest.NewRecorder()
	server.handleComments(rec, req)

	decoded := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &decoded)
	return rec, decoded
}

func TestCommentFileNamingRules(t *testing.T) {
	at := time.Date(2026, 1, 11, 14, 30, 45, 0, time.Local)

	assert.Eq(t, "guide-mk-comments-2601111430.md", commentFileName("docs/guide.md", at, 0))
	assert.Eq(t, "guide-mk-comments-2601111430-2.md", commentFileName("docs/guide.md", at, 2))

	cases := map[string]bool{
		"guide-mk-comments-2601111430.md":   true,
		"guide-mk-comments-2601111430-3.md": true,
		"GUIDE-MK-COMMENTS-2601111430.MD":   true,
		"guide.md":                          false,
		"guide-mk-comments-26011114.md":     false,
		"guide-mk-comments-2601111430.txt":  false,
		"mk-comments-2601111430.md":         false,
	}
	for name, want := range cases {
		assert.Eq(t, want, IsCommentFileName(name))
	}

	assert.True(t, commentFileBelongsTo("guide-mk-comments-2601111430.md", "docs/guide.md"))
	assert.False(t, commentFileBelongsTo("guide-mk-comments-2601111430.md", "docs/other.md"))
	assert.False(t, commentFileBelongsTo("docs/other.md", "docs/other.md"))
}

func TestCommentContentRoundTrip(t *testing.T) {
	created := time.Date(2026, 1, 11, 14, 30, 0, 0, time.Local)
	updated := time.Date(2026, 1, 11, 15, 2, 0, 0, time.Local)

	content := commentContent("docs/guide.md", created, updated, "第一条评论\n第二行\n\n")

	assert.True(t, strings.HasPrefix(content, "---\nmarkview: comments\nsource: docs/guide.md\n"))
	meta, body := splitCommentFrontMatter(content)
	assert.Eq(t, "comments", meta["markview"])
	assert.Eq(t, "docs/guide.md", meta["source"])
	assert.Eq(t, "2026-01-11 14:30", meta["created"])
	assert.Eq(t, "2026-01-11 15:02", meta["updated"])
	assert.Eq(t, "第一条评论\n第二行\n", body)
}

func TestSaveCommentCreatesCommentFile(t *testing.T) {
	server, dir := newCommentTestServer(t, map[string]string{"docs/guide.md": "# Guide"})

	rec, decoded := saveCommentRequest(t, server, commentSaveRequest{
		Source:  "docs/guide.md",
		Content: "这里可以改一下措辞",
	})

	assert.Eq(t, http.StatusOK, rec.Code)
	name, _ := decoded["name"].(string)
	assert.True(t, IsCommentFileName(name))
	assert.Eq(t, "docs/"+name, decoded["file"])

	raw, err := os.ReadFile(filepath.Join(dir, "docs", name))
	assert.NoErr(t, err)
	meta, body := splitCommentFrontMatter(string(raw))
	assert.Eq(t, "docs/guide.md", meta["source"])
	assert.Eq(t, "这里可以改一下措辞\n", body)
}

func TestSaveCommentSameMinuteAddsSequenceSuffix(t *testing.T) {
	server, dir := newCommentTestServer(t, map[string]string{"guide.md": "# Guide"})

	_, first := saveCommentRequest(t, server, commentSaveRequest{Source: "guide.md", Content: "a"})
	_, second := saveCommentRequest(t, server, commentSaveRequest{Source: "guide.md", Content: "b"})
	_, third := saveCommentRequest(t, server, commentSaveRequest{Source: "guide.md", Content: "c"})

	names := []string{first["name"].(string), second["name"].(string), third["name"].(string)}
	assert.Eq(t, 3, len(uniqueStrings(names)))
	assert.True(t, strings.HasSuffix(names[0], ".md"))
	for _, name := range names {
		_, err := os.Stat(filepath.Join(dir, name))
		assert.NoErr(t, err)
	}
}

func TestCommentWriteTargetAddsSequenceSuffixWithinSameMinute(t *testing.T) {
	server, dir := newCommentTestServer(t, map[string]string{"guide.md": "# Guide"})
	sourceAbs := filepath.Join(dir, "guide.md")
	fixed := time.Date(2026, 1, 11, 14, 30, 5, 0, time.Local)

	first, firstName, _, err := server.commentWriteTarget(sourceAbs, "guide.md", "", fixed)
	assert.NoErr(t, err)
	assert.Eq(t, "guide-mk-comments-2601111430.md", firstName)
	assert.NoErr(t, os.WriteFile(first, []byte("x"), 0o644))

	second, secondName, _, err := server.commentWriteTarget(sourceAbs, "guide.md", "", fixed)
	assert.NoErr(t, err)
	assert.Eq(t, "guide-mk-comments-2601111430-2.md", secondName)
	assert.NoErr(t, os.WriteFile(second, []byte("x"), 0o644))

	third, thirdName, _, err := server.commentWriteTarget(sourceAbs, "guide.md", "", fixed)
	assert.NoErr(t, err)
	assert.Eq(t, "guide-mk-comments-2601111430-3.md", thirdName)
	assert.True(t, third != "")
}

func TestSaveCommentOverwritesCommentFileKeepingCreated(t *testing.T) {
	server, dir := newCommentTestServer(t, map[string]string{"guide.md": "# Guide"})
	_, createdEntry := saveCommentRequest(t, server, commentSaveRequest{Source: "guide.md", Content: "旧内容"})
	file := createdEntry["name"].(string)
	firstRaw, err := os.ReadFile(filepath.Join(dir, file))
	assert.NoErr(t, err)
	createdMeta, _ := splitCommentFrontMatter(string(firstRaw))

	rec, decoded := saveCommentRequest(t, server, commentSaveRequest{
		Source:  "guide.md",
		File:    file,
		Content: "新内容",
	})

	assert.Eq(t, http.StatusOK, rec.Code)
	assert.Eq(t, file, decoded["name"])
	raw, err := os.ReadFile(filepath.Join(dir, file))
	assert.NoErr(t, err)
	meta, body := splitCommentFrontMatter(string(raw))
	assert.Eq(t, "新内容\n", body)
	assert.Eq(t, createdMeta["created"], meta["created"])
}

func TestSaveCommentRejectsNonCommentTarget(t *testing.T) {
	server, dir := newCommentTestServer(t, map[string]string{
		"guide.md":                        "# Guide",
		"notes.md":                        "# Notes",
		"other-mk-comments-2601111430.md": "x",
	})

	for _, file := range []string{"notes.md", "other-mk-comments-2601111430.md"} {
		rec, decoded := saveCommentRequest(t, server, commentSaveRequest{Source: "guide.md", File: file, Content: "hack"})
		assert.Eq(t, http.StatusBadRequest, rec.Code)
		assert.True(t, decoded["error"] != nil)
	}
	// 目标文件必须原样保留
	raw, err := os.ReadFile(filepath.Join(dir, "notes.md"))
	assert.NoErr(t, err)
	assert.Eq(t, "# Notes", string(raw))
}

func TestSaveCommentRejectsSourceOutsideProject(t *testing.T) {
	server, _ := newCommentTestServer(t, map[string]string{"guide.md": "# Guide"})

	for _, source := range []string{"", "../secret.md", "docs/../../secret.md", "guide.txt"} {
		rec, decoded := saveCommentRequest(t, server, commentSaveRequest{Source: source, Content: "x"})
		assert.Eq(t, http.StatusBadRequest, rec.Code)
		assert.True(t, decoded["error"] != nil, "source %q should be rejected", source)
	}
}

func TestSaveCommentRequiresLoopbackAndActionHeader(t *testing.T) {
	server, dir := newCommentTestServer(t, map[string]string{"guide.md": "# Guide"})
	body := `{"source":"guide.md","content":"x"}`

	noHeader := httptest.NewRequest(http.MethodPost, "/api/comments", strings.NewReader(body))
	noHeader.RemoteAddr = "127.0.0.1:1234"
	rec := httptest.NewRecorder()
	server.handleComments(rec, noHeader)
	assert.Eq(t, http.StatusForbidden, rec.Code)

	remote := httptest.NewRequest(http.MethodPost, "/api/comments", strings.NewReader(body))
	remote.RemoteAddr = "192.168.1.20:1234"
	remote.Header.Set(commentActionHeader, commentActionValue)
	rec = httptest.NewRecorder()
	server.handleComments(rec, remote)
	assert.Eq(t, http.StatusForbidden, rec.Code)

	entries, err := os.ReadDir(dir)
	assert.NoErr(t, err)
	assert.Eq(t, 1, len(entries))
}

func TestListCommentsReturnsNewestFirstWithMeta(t *testing.T) {
	server, _ := newCommentTestServer(t, map[string]string{"docs/guide.md": "# Guide"})
	for _, content := range []string{"first", "second", "third"} {
		saveCommentRequest(t, server, commentSaveRequest{Source: "docs/guide.md", Content: content})
	}
	// 别的文章的评论不应出现在列表里
	assert.NoErr(t, os.WriteFile(filepath.Join(server.Root.RealPath, "docs", "other-mk-comments-2601111430.md"), []byte("x"), 0o644))

	req := httptest.NewRequest(http.MethodGet, "/api/comments?source=docs/guide.md", nil)
	rec := httptest.NewRecorder()
	server.handleComments(rec, req)
	assert.Eq(t, http.StatusOK, rec.Code)

	var resp struct {
		Files []commentFileEntry `json:"files"`
	}
	assert.NoErr(t, json.Unmarshal(rec.Body.Bytes(), &resp))
	assert.Eq(t, 3, len(resp.Files))
	assert.True(t, resp.Files[0].Name > resp.Files[1].Name, "expected newest first: %#v", resp.Files)
	assert.True(t, strings.HasPrefix(resp.Files[0].File, "docs/guide-mk-comments-"))
	assert.True(t, resp.Files[0].Created != "" && resp.Files[0].Updated != "")
}

func TestFileTreeHidesCommentFiles(t *testing.T) {
	dir := t.TempDir()
	assert.NoErr(t, os.WriteFile(filepath.Join(dir, "guide.md"), []byte("# Guide"), 0o644))
	assert.NoErr(t, os.WriteFile(filepath.Join(dir, "guide-mk-comments-2601111430.md"), []byte("x"), 0o644))

	nodes, err := buildFileTreeForConfig(dir, config.Config{})
	assert.NoErr(t, err)

	names := make([]string, 0, len(nodes))
	for _, node := range nodes {
		names = append(names, node.Name)
	}
	assert.Eq(t, []string{"guide.md"}, names)
}

func TestMarkdownChangeSkipsCommentFiles(t *testing.T) {
	_, ok := markdownChangeFromRel("guide-mk-comments-2601111430.md", "update", config.Config{})
	assert.False(t, ok)

	change, ok := markdownChangeFromRel("docs/guide.md", "update", config.Config{})
	assert.True(t, ok)
	assert.Eq(t, "docs/guide.md", change.Rel)
}

func TestCommentPreviewRendersBodyWithoutFrontMatter(t *testing.T) {
	created := time.Date(2026, 1, 11, 12, 0, 0, 0, time.Local)
	content := commentContent("guide.md", created, created, "## 结构建议\n\n- 合并第一节\n")
	server, _ := newCommentTestServer(t, map[string]string{
		"guide.md":                        "# Guide",
		"guide-mk-comments-2612111200.md": content,
	})

	req := httptest.NewRequest(http.MethodGet, "/api/comments/preview?file=guide-mk-comments-2612111200.md", nil)
	rec := httptest.NewRecorder()
	server.handleCommentPreview(rec, req)

	assert.Eq(t, http.StatusOK, rec.Code)
	body := rec.Body.String()
	assert.True(t, strings.Contains(body, "<h2"), "expected rendered heading: %s", body)
	assert.True(t, strings.Contains(body, "合并第一节"))
	// front matter 不能被渲染成元信息表格
	assert.False(t, strings.Contains(body, "<table>"), "front matter rendered as table: %s", body)
	assert.False(t, strings.Contains(body, "markview"))
}

func TestCommentPreviewRejectsNonCommentFile(t *testing.T) {
	server, _ := newCommentTestServer(t, map[string]string{"guide.md": "# Guide"})

	req := httptest.NewRequest(http.MethodGet, "/api/comments/preview?file=guide.md", nil)
	rec := httptest.NewRecorder()
	server.handleCommentPreview(rec, req)
	assert.Eq(t, http.StatusBadRequest, rec.Code)
}

func uniqueStrings(values []string) []string {
	seen := map[string]struct{}{}
	result := make([]string, 0, len(values))
	for _, value := range values {
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		result = append(result, value)
	}
	return result
}
