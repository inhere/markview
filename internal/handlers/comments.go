package handlers

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// 评论（批注）功能的文件规则集中在这里：<stem>-mk-comments-<yymmddhhMM>[-N].md，
// 与源 markdown 同目录。后续「在线编辑 md」可以复用 writeProjectFile 的边界检查和原子写，
// 但不要放宽这里的命名校验：写接口只允许写符合规则的评论文件。
const (
	commentFileMarker     = "-mk-comments-"
	commentFileTimeLayout = "0601021504"       // yymmddhhMM
	commentMetaTimeLayout = "2006-01-02 15:04" // front matter 里的人类可读时间
	commentBodyMaxBytes   = 256 << 10
	commentFileMaxSeq     = 500
	commentActionHeader   = "X-MarkView-Action"
	commentActionValue    = "comments"
)

var commentFileNamePattern = regexp.MustCompile(`(?i)^(.+)` + regexp.QuoteMeta(commentFileMarker) + `(\d{10})(?:-(\d+))?\.md$`)

// commentFileParts 拆出评论文件名里的源文件名主体、时间戳和同分钟序号。
func commentFileParts(name string) (stem, stamp string, seq int, ok bool) {
	match := commentFileNamePattern.FindStringSubmatch(filepath.Base(name))
	if match == nil {
		return "", "", 0, false
	}
	seq = 0
	if match[3] != "" {
		_, _ = fmt.Sscanf(match[3], "%d", &seq)
	}
	return match[1], match[2], seq, true
}

// IsCommentFileName 判断文件名是否是 markview 生成的评论文件。
func IsCommentFileName(name string) bool {
	_, _, _, ok := commentFileParts(name)
	return ok
}

// commentFileBelongsTo 判断评论文件名是否由该源文件生成，避免用 A 文章的评论名去写 B 文章。
func commentFileBelongsTo(fileName, sourceName string) bool {
	stem, _, _, ok := commentFileParts(fileName)
	if !ok {
		return false
	}
	return strings.EqualFold(stem, commentSourceStem(sourceName))
}

// commentSourceStem 取源文件名去掉扩展名后的主体：docs/guide.md -> guide。
func commentSourceStem(sourceName string) string {
	base := filepath.Base(sourceName)
	return strings.TrimSuffix(base, filepath.Ext(base))
}

// commentFileName 按规则拼出评论文件名；seq>0 时追加同分钟序号。
func commentFileName(sourceName string, at time.Time, seq int) string {
	name := commentSourceStem(sourceName) + commentFileMarker + at.Format(commentFileTimeLayout)
	if seq > 0 {
		name += fmt.Sprintf("-%d", seq)
	}
	return name + ".md"
}

// commentContent 生成评论文件内容：固定 front matter + 用户整段正文。
func commentContent(sourcePath string, created, updated time.Time, body string) string {
	var builder strings.Builder
	builder.WriteString("---\n")
	builder.WriteString("markview: comments\n")
	builder.WriteString("source: ")
	builder.WriteString(filepath.ToSlash(sourcePath))
	builder.WriteString("\ncreated: ")
	builder.WriteString(created.Format(commentMetaTimeLayout))
	builder.WriteString("\nupdated: ")
	builder.WriteString(updated.Format(commentMetaTimeLayout))
	builder.WriteString("\n---\n\n")
	builder.WriteString(strings.TrimRight(body, "\r\n"))
	builder.WriteString("\n")
	return builder.String()
}

// splitCommentFrontMatter 拆出 front matter 键值（小写键）和正文，供覆盖保存时保留 created。
func splitCommentFrontMatter(content string) (map[string]string, string) {
	meta := map[string]string{}
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	if !strings.HasPrefix(normalized, "---\n") {
		return meta, normalized
	}
	rest := normalized[len("---\n"):]
	end := strings.Index(rest, "\n---")
	if end < 0 {
		return meta, normalized
	}
	for _, line := range strings.Split(rest[:end], "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		meta[strings.ToLower(strings.TrimSpace(key))] = strings.TrimSpace(value)
	}
	body := strings.TrimLeft(rest[end+len("\n---"):], "\n")
	return meta, body
}

// writeProjectFile 原子写入项目内文件：同目录临时文件 + rename，写失败不会破坏原文件。
func writeProjectFile(target string, data []byte) error {
	dir := filepath.Dir(target)
	temp, err := os.CreateTemp(dir, ".markview-write-*")
	if err != nil {
		return err
	}
	tempName := temp.Name()
	defer os.Remove(tempName)

	if _, err := temp.Write(data); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tempName, 0o644); err != nil {
		return err
	}
	return os.Rename(tempName, target)
}

type commentFileEntry struct {
	File    string `json:"file"`
	Name    string `json:"name"`
	Created string `json:"created"`
	Updated string `json:"updated"`
}

type commentSaveRequest struct {
	Source  string `json:"source"`
	File    string `json:"file"`
	Content string `json:"content"`
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

// handleCommentPreview 只渲染评论文件正文（去掉 front matter），供面板预览用。
func (server *ProjectServer) handleCommentPreview(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	file := strings.TrimSpace(strings.ReplaceAll(r.URL.Query().Get("file"), "\\", "/"))
	if !IsCommentFileName(path.Base(file)) {
		writeJSONError(w, http.StatusBadRequest, "file is not a comment file")
		return
	}

	target, err := server.Root.Resolve("/" + strings.TrimLeft(file, "/"))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	info, err := os.Stat(target)
	if err != nil || info.IsDir() {
		writeJSONError(w, http.StatusNotFound, "comment file not found")
		return
	}

	raw, err := os.ReadFile(target)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}
	_, body := splitCommentFrontMatter(string(raw))
	html, err := renderMarkdownSource([]byte(body))
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(html))
}

// handleComments 服务评论读写：GET 列出某篇源文件的评论文件，POST 新建或覆盖一个评论文件。
func (server *ProjectServer) handleComments(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		server.listComments(w, r)
	case http.MethodPost:
		server.saveComment(w, r)
	default:
		w.Header().Set("Allow", "GET, POST")
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (server *ProjectServer) listComments(w http.ResponseWriter, r *http.Request) {
	sourceAbs, sourceRel, err := server.resolveCommentSource(r.URL.Query().Get("source"))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}

	entries, err := os.ReadDir(filepath.Dir(sourceAbs))
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}

	files := make([]commentFileEntry, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !commentFileBelongsTo(entry.Name(), filepath.Base(sourceAbs)) {
			continue
		}
		target := filepath.Join(filepath.Dir(sourceAbs), entry.Name())
		files = append(files, commentFileEntry{
			File:    path.Join(path.Dir(sourceRel), entry.Name()),
			Name:    entry.Name(),
			Created: readCommentCreatedAt(target),
			Updated: readCommentUpdatedAt(target),
		})
	}
	// 文件名里的 yymmddhhMM 决定顺序；倒序把最新评论排在最前。
	sort.Slice(files, func(i, j int) bool { return files[i].Name > files[j].Name })

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"files": files})
}

func (server *ProjectServer) saveComment(w http.ResponseWriter, r *http.Request) {
	if err := commentWriteAllowed(r); err != nil {
		writeJSONError(w, http.StatusForbidden, err.Error())
		return
	}

	var req commentSaveRequest
	decoder := json.NewDecoder(io.LimitReader(r.Body, commentBodyMaxBytes))
	if err := decoder.Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}

	sourceAbs, sourceRel, err := server.resolveCommentSource(req.Source)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}

	now := time.Now()
	target, name, created, err := server.commentWriteTarget(sourceAbs, sourceRel, strings.TrimSpace(req.File), now)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}

	content := commentContent(sourceRel, created, now, req.Content)
	if err := writeProjectFile(target, []byte(content)); err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(commentFileEntry{
		File:    path.Join(path.Dir(sourceRel), name),
		Name:    name,
		Created: created.Format(commentMetaTimeLayout),
		Updated: now.Format(commentMetaTimeLayout),
	})
}

// commentWriteTarget 决定要写的评论文件：file 为空时按规则新建（同分钟冲突自动 -2、-3），
// 非空时只允许覆盖同源文件已存在的评论文件。created 在覆盖时沿用原值。
func (server *ProjectServer) commentWriteTarget(sourceAbs, sourceRel, file string, now time.Time) (target, name string, created time.Time, err error) {
	dir := filepath.Dir(sourceAbs)

	if file != "" {
		rel := filepath.ToSlash(strings.TrimLeft(file, "/"))
		if !commentFileBelongsTo(path.Base(rel), filepath.Base(sourceAbs)) {
			return "", "", time.Time{}, fmt.Errorf("file is not a comment file of %s", filepath.Base(sourceAbs))
		}
		target, err = server.Root.Resolve("/" + rel)
		if err != nil {
			return "", "", time.Time{}, err
		}
		info, statErr := os.Stat(target)
		if statErr != nil {
			return "", "", time.Time{}, statErr
		}
		if info.IsDir() {
			return "", "", time.Time{}, fmt.Errorf("target is a directory")
		}
		raw, readErr := os.ReadFile(target)
		if readErr != nil {
			return "", "", time.Time{}, readErr
		}
		meta, _ := splitCommentFrontMatter(string(raw))
		created = parseCommentMetaTime(meta["created"], info.ModTime())
		return target, path.Base(rel), created, nil
	}

	// 同一分钟的第 1 份用无后缀名，第 2、3 份用 -2、-3，读起来就是“这一分钟的第几份”。
	for copyIndex := 1; copyIndex <= commentFileMaxSeq; copyIndex++ {
		suffix := 0
		if copyIndex > 1 {
			suffix = copyIndex
		}
		candidate := commentFileName(filepath.Base(sourceAbs), now, suffix)
		candidatePath := filepath.Join(dir, candidate)
		if _, statErr := os.Stat(candidatePath); statErr == nil {
			continue
		} else if !os.IsNotExist(statErr) {
			return "", "", time.Time{}, statErr
		}
		return candidatePath, candidate, now, nil
	}
	return "", "", time.Time{}, fmt.Errorf("too many comment files for this minute")
}

// resolveCommentSource 把前端传来的相对路径解析成项目内的真实 markdown 文件。
func (server *ProjectServer) resolveCommentSource(source string) (absPath, relPath string, err error) {
	rel := strings.TrimSpace(strings.ReplaceAll(source, "\\", "/"))
	if rel == "" {
		return "", "", fmt.Errorf("source is required")
	}
	if !strings.EqualFold(path.Ext(rel), ".md") {
		return "", "", fmt.Errorf("source must be a markdown file")
	}
	absPath, err = server.Root.Resolve("/" + strings.TrimLeft(rel, "/"))
	if err != nil {
		return "", "", err
	}
	info, err := os.Stat(absPath)
	if err != nil {
		return "", "", err
	}
	if info.IsDir() {
		return "", "", fmt.Errorf("source is a directory")
	}
	relative, err := filepath.Rel(server.Root.RealPath, absPath)
	if err != nil {
		return "", "", err
	}
	return absPath, filepath.ToSlash(relative), nil
}

// commentWriteAllowed 只允许本机页面写入，并要求自定义请求头，避免局域网或跨站表单直接落盘。
func commentWriteAllowed(r *http.Request) error {
	if r.Header.Get(commentActionHeader) != commentActionValue {
		return fmt.Errorf("missing %s header", commentActionHeader)
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("comment writing is only allowed from localhost")
	}
	return nil
}

func readCommentCreatedAt(filePath string) string {
	info, err := os.Stat(filePath)
	if err != nil {
		return ""
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return ""
	}
	meta, _ := splitCommentFrontMatter(string(raw))
	return parseCommentMetaTime(meta["created"], info.ModTime()).Format(commentMetaTimeLayout)
}

func readCommentUpdatedAt(filePath string) string {
	info, err := os.Stat(filePath)
	if err != nil {
		return ""
	}
	return info.ModTime().Format(commentMetaTimeLayout)
}

func parseCommentMetaTime(value string, fallback time.Time) time.Time {
	if parsed, err := time.ParseInLocation(commentMetaTimeLayout, value, time.Local); err == nil {
		return parsed
	}
	return fallback
}
