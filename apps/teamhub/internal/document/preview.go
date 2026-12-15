// Document previews are signed capability URLs for My Documents files. A URL
// names the account, the issuing login session, the entry Document Version,
// and its expiry; every request resolves the path against the entry's current
// folder and re-checks that the issuing session is still active and the caller
// still has read access.

package document

import (
	"context"
	"encoding/hex"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

const (
	// PreviewLinkTTL is how long a preview URL stays valid on remote
	// deployments (also capped by the issuing login session's expires_at).
	PreviewLinkTTL = 24 * time.Hour
	// LocalPreviewLinkTTL is how long a preview URL stays valid on local
	// desktop installations. Kept under the 32-bit signed setTimeout ceiling
	// (2^31 - 1 ms ≈ 24.85 days) so even unrefreshed older browser tabs cannot
	// overflow their expiry timer, while remaining effectively non-expiring
	// for normal local preview sessions.
	LocalPreviewLinkTTL = 24 * 24 * time.Hour
	previewTokenDomain  = "teamhub/document-preview/v1"
	// maxPreviewDepth bounds the folder levels one request path may walk.
	maxPreviewDepth = 64
)

// Errors returned by PreviewService.
var (
	ErrInvalidPath     = errors.New("document preview path is invalid")
	ErrPreviewNotFound = errors.New("document preview was not found")
)

// PreviewService signs and resolves Document preview URLs.
type PreviewService struct {
	pool         *pgxpool.Pool
	objects      artifactstore.ObjectStore
	publicOrigin string
	key          []byte
	ttl          time.Duration
	now          func() time.Time
}

// PreviewLink is a signed preview URL and its expiry.
type PreviewLink struct {
	PreviewURL string
	ExpiresAt  time.Time
}

// File is one previewed file's stored content.
type File struct {
	Filename  string
	MediaType string
	ObjectKey string
	SHA256    string
	SizeBytes int64
}

// previewToken is what a preview URL signs.
type previewToken struct {
	AccountID string `json:"a"`
	SessionID string `json:"s"`
	VersionID string `json:"v"`
	ExpiresAt int64  `json:"e"`
}

// previewEntry is the previewed Document Version and the folder its siblings
// resolve against. placementID is nil when the account sees the Document
// without a My Documents placement; then only the entry is served.
type previewEntry struct {
	tenantID, principalActorID, documentID string
	placementID, folderID                  *string
	sessionExpiresAt                       time.Time
	file                                   File
}

// NewPreviewService returns a PreviewService that signs with key and uses ttl
// (defaulting to PreviewLinkTTL when ttl <= 0).
func NewPreviewService(pool *pgxpool.Pool, objects artifactstore.ObjectStore, publicOrigin string, key []byte, ttl time.Duration) *PreviewService {
	if ttl <= 0 {
		ttl = PreviewLinkTTL
	}
	return &PreviewService{
		pool: pool, objects: objects, publicOrigin: strings.TrimRight(publicOrigin, "/"),
		key: key, ttl: ttl, now: time.Now,
	}
}

// Create signs a session-bound preview URL for a Document Version the account
// can read.
func (s *PreviewService) Create(ctx context.Context, accountID, sessionID, documentVersionID string) (PreviewLink, error) {
	if s == nil || s.pool == nil || s.objects == nil || len(s.key) == 0 ||
		accountID == "" || sessionID == "" || documentVersionID == "" {
		return PreviewLink{}, ErrPreviewNotFound
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return PreviewLink{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	entry, err := loadPreviewEntry(ctx, tx, accountID, sessionID, documentVersionID)
	if err != nil {
		return PreviewLink{}, err
	}
	if canonical, pathErr := canonicalRequestPath("/" + entry.file.Filename); pathErr != nil || canonical != entry.file.Filename {
		return PreviewLink{}, ErrInvalidPath
	}
	if err := s.verifyObject(ctx, entry.file); err != nil {
		return PreviewLink{}, err
	}
	expiresAt, ok := s.effectiveExpiresAt(s.now(), entry.sessionExpiresAt)
	if !ok {
		return PreviewLink{}, ErrPreviewNotFound
	}
	token, err := secretbox.Sign(s.key, previewTokenDomain, previewToken{
		AccountID: accountID, SessionID: sessionID, VersionID: documentVersionID, ExpiresAt: expiresAt.Unix(),
	})
	if err != nil {
		return PreviewLink{}, err
	}
	return PreviewLink{
		PreviewURL: s.publicOrigin + "/v0/document-previews/" + token + "/" + url.PathEscape(entry.file.Filename),
		ExpiresAt:  expiresAt,
	}, nil
}

func (s *PreviewService) effectiveExpiresAt(now, sessionExpiresAt time.Time) (time.Time, bool) {
	nowUTC := now.UTC()
	ttl := s.ttl
	if ttl <= 0 {
		ttl = PreviewLinkTTL
	}
	expiresAt := nowUTC.Add(ttl)
	if !sessionExpiresAt.IsZero() && sessionExpiresAt.UTC().Before(expiresAt) {
		expiresAt = sessionExpiresAt.UTC()
	}
	expiresAt = expiresAt.Truncate(time.Second)
	if expiresAt.Unix() <= nowUTC.Unix() {
		return time.Time{}, false
	}
	return expiresAt, true
}

// Resolve serves the entry at its signed Version and any other path at the
// current Version of the readable Document placed there, relative to the
// entry's folder.
func (s *PreviewService) Resolve(ctx context.Context, token, requestPath string) (File, error) {
	if s == nil || s.pool == nil || s.objects == nil {
		return File{}, ErrPreviewNotFound
	}
	signed, ok := s.verifyToken(token)
	if !ok {
		return File{}, ErrPreviewNotFound
	}
	canonicalPath, err := canonicalRequestPath(requestPath)
	if err != nil {
		return File{}, ErrPreviewNotFound
	}
	segments := strings.Split(canonicalPath, "/")
	if len(segments) > maxPreviewDepth {
		return File{}, ErrPreviewNotFound
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return File{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	entry, err := loadPreviewEntry(ctx, tx, signed.AccountID, signed.SessionID, signed.VersionID)
	if err != nil {
		return File{}, err
	}
	file := entry.file
	if canonicalPath != entry.file.Filename {
		if entry.placementID == nil {
			return File{}, ErrPreviewNotFound
		}
		if file, err = resolvePreviewSibling(ctx, tx, signed.AccountID, entry, segments); err != nil {
			return File{}, err
		}
	}
	if err := s.verifyObject(ctx, file); err != nil {
		return File{}, err
	}
	return file, nil
}

func loadPreviewEntry(ctx context.Context, tx pgx.Tx, accountID, sessionID, documentVersionID string) (previewEntry, error) {
	var entry previewEntry
	err := tx.QueryRow(ctx, `
		SELECT version.tenant_id,principal.id,version.document_id,
			version.filename,version.media_type,version.size_bytes,version.sha256,
			version.content_object_id,placement.id,placement.parent_id,
			session.expires_at
		FROM document_versions version
		JOIN documents document ON document.id=version.document_id
			AND document.tenant_id=version.tenant_id AND document.status='active'
		JOIN auth_sessions session ON session.id=$3
			AND session.account_id=$2
			AND session.revoked_at IS NULL
			AND session.expires_at>clock_timestamp()
		JOIN actors principal ON principal.account_id=$2 AND principal.kind='human'
			AND principal.tenant_id=document.tenant_id
		LEFT JOIN document_placements placement ON placement.document_id=document.id
			AND placement.tenant_id=document.tenant_id AND placement.scope_kind='personal'
			AND placement.owner_human_actor_id=principal.id
			AND placement.node_kind='document' AND placement.deleted_at IS NULL
		WHERE version.id=$1
	`, documentVersionID, accountID, sessionID).Scan(
		&entry.tenantID, &entry.principalActorID, &entry.documentID,
		&entry.file.Filename, &entry.file.MediaType, &entry.file.SizeBytes,
		&entry.file.SHA256, &entry.file.ObjectKey, &entry.placementID, &entry.folderID,
		&entry.sessionExpiresAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return previewEntry{}, ErrPreviewNotFound
	}
	if err != nil {
		return previewEntry{}, err
	}
	readable, err := CanReadInTx(ctx, tx, accountID, entry.documentID)
	if err != nil {
		return previewEntry{}, err
	}
	if !readable {
		return previewEntry{}, ErrPreviewNotFound
	}
	return entry, nil
}

// resolvePreviewSibling walks the folder names below the entry's folder and
// returns the first readable Document, by placement ID, whose current Version
// file name matches the last segment.
func resolvePreviewSibling(ctx context.Context, tx pgx.Tx, accountID string, entry previewEntry, segments []string) (File, error) {
	rows, err := tx.Query(ctx, `
		WITH RECURSIVE folder AS (
			SELECT $3::text AS id,1 AS depth
			UNION ALL
			SELECT child.id,folder.depth+1
			FROM folder
			JOIN document_placements child ON child.tenant_id=$1
				AND child.owner_human_actor_id=$2 AND child.scope_kind='personal'
				AND child.node_kind='folder' AND child.deleted_at IS NULL
				AND child.parent_id IS NOT DISTINCT FROM folder.id
				AND child.name=($4::text[])[folder.depth]
			WHERE folder.depth<cardinality($4::text[])
		)
		SELECT document.id,version.filename,version.media_type,version.size_bytes,
			version.sha256,version.content_object_id
		FROM folder
		JOIN document_placements placement ON placement.tenant_id=$1
			AND placement.owner_human_actor_id=$2 AND placement.scope_kind='personal'
			AND placement.node_kind='document' AND placement.deleted_at IS NULL
			AND placement.parent_id IS NOT DISTINCT FROM folder.id AND placement.id<>$5
		JOIN documents document ON document.id=placement.document_id
			AND document.tenant_id=placement.tenant_id AND document.status='active'
		JOIN document_versions version ON version.id=document.current_version_id
			AND version.document_id=document.id AND version.tenant_id=document.tenant_id
		WHERE folder.depth=cardinality($4::text[])
			AND version.filename=($4::text[])[cardinality($4::text[])]
		ORDER BY placement.id
	`, entry.tenantID, entry.principalActorID, entry.folderID, segments, *entry.placementID)
	if err != nil {
		return File{}, err
	}
	type candidate struct {
		documentID string
		file       File
	}
	var candidates []candidate
	for rows.Next() {
		var found candidate
		if err := rows.Scan(&found.documentID, &found.file.Filename, &found.file.MediaType,
			&found.file.SizeBytes, &found.file.SHA256, &found.file.ObjectKey); err != nil {
			rows.Close()
			return File{}, err
		}
		candidates = append(candidates, found)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return File{}, err
	}
	for _, found := range candidates {
		readable, err := CanReadInTx(ctx, tx, accountID, found.documentID)
		if err != nil {
			return File{}, err
		}
		if readable {
			return found.file, nil
		}
	}
	return File{}, ErrPreviewNotFound
}

func (s *PreviewService) verifyToken(token string) (previewToken, bool) {
	var signed previewToken
	if !secretbox.Verify(s.key, previewTokenDomain, token, &signed) || signed.AccountID == "" ||
		signed.SessionID == "" || signed.VersionID == "" || s.now().Unix() >= signed.ExpiresAt {
		return previewToken{}, false
	}
	return signed, true
}

func (s *PreviewService) verifyObject(ctx context.Context, file File) error {
	object, err := s.objects.Head(ctx, file.ObjectKey)
	if err != nil || object.Key != file.ObjectKey || object.Size != file.SizeBytes ||
		hex.EncodeToString(object.SHA256[:]) != file.SHA256 {
		return ErrPreviewNotFound
	}
	return nil
}

func canonicalRequestPath(requestPath string) (string, error) {
	trimmed := strings.TrimPrefix(requestPath, "/")
	if trimmed == "" || strings.ContainsAny(trimmed, "\\\x00") || hasPercentEncodedSequence(trimmed) {
		return "", ErrInvalidPath
	}
	segments := strings.Split(trimmed, "/")
	for _, segment := range segments {
		if segment == "" || segment == "." || segment == ".." {
			return "", ErrInvalidPath
		}
	}
	return trimmed, nil
}

// hasPercentEncodedSequence detects percent-encoded residue such as %2e or %2f
// after single URL decoding while allowing ordinary filenames containing a
// literal percent sign (for example "Q3-100%-report.html").
func hasPercentEncodedSequence(value string) bool {
	for i := 0; i+2 < len(value); i++ {
		if value[i] == '%' && isASCIIHex(value[i+1]) && isASCIIHex(value[i+2]) {
			return true
		}
	}
	return false
}

func isASCIIHex(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}
