package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const defaultMaxFileSize int64 = 20 << 20 // 20MB
const defaultMaxTotalSize int64 = 1 << 30 // 1GB

var errFileTooLarge = errors.New("file too large")
var errStorageFull = errors.New("storage full")

var fileIdPattern = regexp.MustCompile(`^[a-z0-9]{1,64}$`)

type FileMeta struct {
	Id       string `json:"id"`
	Name     string `json:"name"`
	Size     int64  `json:"size"`
	Uploader string `json:"uploader"`
	SenderId string `json:"senderId"`
	Time     int64  `json:"time"`
}

type FileStore struct {
	dir        string
	maxSize    int64
	totalLimit int64
	uploadMu   sync.Mutex
	mu         sync.RWMutex
	files      map[string]*FileMeta
	totalSize  int64
}

func newFileStore(dir string, maxSize, totalLimit int64) (*FileStore, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	store := &FileStore{dir: dir, maxSize: maxSize, totalLimit: totalLimit, files: make(map[string]*FileMeta)}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			continue
		}
		var meta FileMeta
		if err := json.Unmarshal(data, &meta); err != nil {
			continue
		}
		if !fileIdPattern.MatchString(meta.Id) {
			continue
		}
		info, err := os.Stat(store.path(meta.Id))
		if err != nil || info.IsDir() {
			continue
		}
		meta.Size = info.Size()
		store.files[meta.Id] = &meta
		store.totalSize += meta.Size
	}
	return store, nil
}

func (s *FileStore) path(id string) string {
	return filepath.Join(s.dir, id)
}

func (s *FileStore) metaPath(id string) string {
	return filepath.Join(s.dir, id+".json")
}

func (s *FileStore) List() []*FileMeta {
	s.mu.RLock()
	defer s.mu.RUnlock()
	list := make([]*FileMeta, 0, len(s.files))
	for _, meta := range s.files {
		list = append(list, meta)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Time > list[j].Time })
	return list
}

func (s *FileStore) Get(id string) (*FileMeta, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	meta, ok := s.files[id]
	return meta, ok
}

func (s *FileStore) TotalSize() int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.totalSize
}

func (s *FileStore) TotalLimit() int64 {
	return s.totalLimit
}

func (s *FileStore) Save(name, uploader, senderId string, r io.Reader) (*FileMeta, error) {
	s.uploadMu.Lock()
	defer s.uploadMu.Unlock()

	remaining := s.totalLimit - s.TotalSize()
	if remaining <= 0 {
		return nil, errStorageFull
	}
	limit := s.maxSize
	if remaining < limit {
		limit = remaining
	}

	id := newFileId()
	tmp := filepath.Join(s.dir, id+".part")
	f, err := os.Create(tmp)
	if err != nil {
		return nil, err
	}
	size, copyErr := io.Copy(f, io.LimitReader(r, limit+1))
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		os.Remove(tmp)
		if copyErr != nil {
			return nil, copyErr
		}
		return nil, closeErr
	}
	if size > s.maxSize {
		os.Remove(tmp)
		return nil, errFileTooLarge
	}
	if size > remaining {
		os.Remove(tmp)
		return nil, errStorageFull
	}

	meta := &FileMeta{
		Id:       id,
		Name:     sanitizeFileName(name),
		Size:     size,
		Uploader: limitText(uploader, 32),
		SenderId: limitText(senderId, 64),
		Time:     time.Now().UnixMilli(),
	}
	data, err := json.Marshal(meta)
	if err != nil {
		os.Remove(tmp)
		return nil, err
	}
	if err := os.WriteFile(s.metaPath(id), data, 0o644); err != nil {
		os.Remove(tmp)
		return nil, err
	}
	if err := os.Rename(tmp, s.path(id)); err != nil {
		os.Remove(tmp)
		os.Remove(s.metaPath(id))
		return nil, err
	}

	s.mu.Lock()
	s.files[id] = meta
	s.totalSize += size
	s.mu.Unlock()
	return meta, nil
}

func (s *FileStore) Delete(id string) (*FileMeta, error) {
	s.mu.Lock()
	meta, ok := s.files[id]
	if ok {
		delete(s.files, id)
		s.totalSize -= meta.Size
	}
	s.mu.Unlock()
	if !ok {
		return nil, os.ErrNotExist
	}
	os.Remove(s.path(id))
	os.Remove(s.metaPath(id))
	return meta, nil
}

func newFileId() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return hex.EncodeToString(buf)
}

func sanitizeFileName(name string) string {
	name = strings.ReplaceAll(name, "\\", "/")
	if i := strings.LastIndex(name, "/"); i >= 0 {
		name = name[i+1:]
	}
	var b strings.Builder
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	runes := []rune(strings.TrimSpace(b.String()))
	if len(runes) > 200 {
		runes = runes[:200]
	}
	name = string(runes)
	if name == "" || name == "." || name == ".." {
		return "file"
	}
	return name
}

func limitText(s string, max int) string {
	runes := []rune(strings.TrimSpace(s))
	if len(runes) > max {
		runes = runes[:max]
	}
	return string(runes)
}

func contentDisposition(name string) string {
	fallback := make([]rune, 0, len(name))
	for _, r := range name {
		if r < 0x20 || r > 0x7e || r == '"' || r == '\\' {
			fallback = append(fallback, '_')
		} else {
			fallback = append(fallback, r)
		}
	}
	ascii := strings.TrimSpace(string(fallback))
	if ascii == "" {
		ascii = "file"
	}
	return "attachment; filename=\"" + ascii + "\"; filename*=UTF-8''" + encodeRFC5987(name)
}

func encodeRFC5987(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func handleFiles(store *FileStore, hub *Hub) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, map[string]any{
				"files":        store.List(),
				"totalSize":    store.TotalSize(),
				"maxTotalSize": store.TotalLimit(),
			})

		case http.MethodPost:
			query := r.URL.Query()
			r.Body = http.MaxBytesReader(w, r.Body, store.maxSize+1)
			meta, err := store.Save(query.Get("name"), query.Get("uploader"), query.Get("senderId"), r.Body)
			if err != nil {
				var maxErr *http.MaxBytesError
				if errors.As(err, &maxErr) || errors.Is(err, errFileTooLarge) {
					writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "文件过大，单个文件上限 " + formatSize(store.maxSize)})
					return
				}
				if errors.Is(err, errStorageFull) {
					writeJSON(w, http.StatusInsufficientStorage, map[string]string{"error": "群文件空间不足，总大小上限 " + formatSize(store.TotalLimit())})
					return
				}
				log.Println("Upload error:", err)
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "上传失败"})
				return
			}
			hub.notifyFilesChanged("upload", meta)
			writeJSON(w, http.StatusCreated, meta)

		default:
			w.Header().Set("Allow", "GET, POST")
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		}
	}
}

func handleFile(store *FileStore, hub *Hub) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimPrefix(r.URL.Path, "/api/files/")
		if !fileIdPattern.MatchString(id) {
			http.NotFound(w, r)
			return
		}

		switch r.Method {
		case http.MethodGet:
			meta, ok := store.Get(id)
			if !ok {
				http.NotFound(w, r)
				return
			}
			f, err := os.Open(store.path(id))
			if err != nil {
				http.NotFound(w, r)
				return
			}
			defer f.Close()
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
			w.Header().Set("Content-Disposition", contentDisposition(meta.Name))
			io.Copy(w, f)

		case http.MethodDelete:
			meta, err := store.Delete(id)
			if err != nil {
				http.NotFound(w, r)
				return
			}
			hub.notifyFilesChanged("delete", meta)
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})

		default:
			w.Header().Set("Allow", "GET, DELETE")
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		}
	}
}

func formatSize(size int64) string {
	switch {
	case size >= 1<<20:
		return strconv.FormatFloat(float64(size)/(1<<20), 'f', 1, 64) + "MB"
	case size >= 1<<10:
		return strconv.FormatFloat(float64(size)/(1<<10), 'f', 1, 64) + "KB"
	default:
		return strconv.FormatInt(size, 10) + "B"
	}
}
