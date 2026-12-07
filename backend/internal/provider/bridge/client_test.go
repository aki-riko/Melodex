package bridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/aki-riko/Melodex/backend/internal/provider/model"
)

func TestSearchMapsProviderResponse(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/search" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		var request SearchRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		if request.Source != "netease" || request.Keyword != "周杰伦 晴天" {
			t.Fatalf("unexpected payload: %#v", request)
		}
		_ = json.NewEncoder(w).Encode(searchResponse{Songs: []model.Track{{
			ID: "song-1", Source: "netease", Name: "晴天", Artist: "周杰伦",
		}}})
	}))
	defer server.Close()

	client, err := NewClient(server.URL, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	songs, err := client.Search(context.Background(), SearchRequest{
		Source: "netease", Keyword: "周杰伦 晴天",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(songs) != 1 || songs[0].ID != "song-1" || songs[0].Artist != "周杰伦" {
		t.Fatalf("unexpected songs: %#v", songs)
	}
}

func TestSearchReturnsProviderError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(searchResponse{Error: "upstream unavailable"})
	}))
	defer server.Close()
	client, err := NewClient(server.URL, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Search(context.Background(), SearchRequest{Source: "qq", Keyword: "test"})
	if err == nil || err.Error() != "upstream unavailable" {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestLyricLoadsBySongID(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/lyric" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		var request LyricRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		if request.Source != "netease" || request.ID != "2110700883" || request.Cookie != "MUSIC_U=test" {
			t.Fatalf("unexpected payload: %#v", request)
		}
		_ = json.NewEncoder(w).Encode(lyricResponse{Lyric: "[00:01.00]第一句"})
	}))
	defer server.Close()

	client, err := NewClient(server.URL, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	lyric, err := client.Lyric(context.Background(), LyricRequest{
		Source: "netease", ID: "2110700883", Cookie: "MUSIC_U=test",
	})
	if err != nil || lyric != "[00:01.00]第一句" {
		t.Fatalf("lyric = %q, err = %v", lyric, err)
	}
}

func TestResolveMapsProviderResponse(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/resolve" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		var request ResolveRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		if request.Source != "qq" || request.ID != "0025NhlN2yWrP4" || request.Cookie != "qm_keyst=x" {
			t.Fatalf("unexpected payload: %#v", request)
		}
		_ = json.NewEncoder(w).Encode(ResolveResponse{
			URL: "https://ws.stream.qqmusic.qq.com/C4000025NhlN2yWrP4.m4a",
			Ext: "m4a", RefreshedCookie: "qm_keyst=refreshed",
		})
	}))
	defer server.Close()

	client, err := NewClient(server.URL, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	response, err := client.Resolve(context.Background(), ResolveRequest{
		Source: "qq", ID: "0025NhlN2yWrP4", Cookie: "qm_keyst=x",
	})
	if err != nil {
		t.Fatal(err)
	}
	if response.URL != "https://ws.stream.qqmusic.qq.com/C4000025NhlN2yWrP4.m4a" || response.Ext != "m4a" {
		t.Fatalf("unexpected response: %#v", response)
	}
	if response.RefreshedCookie != "qm_keyst=refreshed" {
		t.Fatalf("refreshed cookie = %q", response.RefreshedCookie)
	}
}

func TestResolveReturnsProviderError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(ResolveResponse{Error: "resolve unavailable"})
	}))
	defer server.Close()
	client, err := NewClient(server.URL, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Resolve(context.Background(), ResolveRequest{Source: "netease", ID: "28748583"})
	if err == nil || err.Error() != "resolve unavailable" {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestResolveRequiresSourceAndID(t *testing.T) {
	client, err := NewClient("http://127.0.0.1:1", http.DefaultClient)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Resolve(context.Background(), ResolveRequest{Source: "qq"}); err == nil {
		t.Fatal("缺少 id 时必须报错")
	}
}

func TestCollectionQRAndAccountContracts(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Fatalf("method = %s, want POST", r.Method)
		}
		switch r.URL.Path {
		case "/v1/collections":
			_ = json.NewEncoder(w).Encode(CollectionResponse{
				Collections: []model.RemoteCollection{{ID: "collection-1", Source: "netease"}},
				Songs:       []model.Track{{ID: "song-1", Source: "netease"}},
			})
		case "/v1/qr/create":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"challenge": model.LoginChallenge{Provider: "netease", ChallengeID: "key-1"},
			})
		case "/v1/qr/check":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": model.LoginResult{Provider: "netease", ChallengeID: "key-1", Phase: model.LoginSucceeded},
			})
		case "/v1/account/verify":
			_ = json.NewEncoder(w).Encode(AccountVerifyResponse{VIP: true})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	client, err := NewClient(server.URL, server.Client())
	if err != nil {
		t.Fatal(err)
	}

	collections, err := client.Collections(context.Background(), CollectionRequest{
		Source: "netease", Action: "playlist", ID: "collection-1",
	})
	if err != nil || len(collections.Collections) != 1 || len(collections.Songs) != 1 {
		t.Fatalf("collections = %#v, err=%v", collections, err)
	}
	challenge, err := client.QRCreate(context.Background(), QRCreateRequest{Source: "netease"})
	if err != nil || challenge.ChallengeID != "key-1" {
		t.Fatalf("challenge = %#v, err=%v", challenge, err)
	}
	result, err := client.QRCheck(context.Background(), QRCheckRequest{Source: "netease", Key: "key-1"})
	if err != nil || result.Phase != model.LoginSucceeded {
		t.Fatalf("result = %#v, err=%v", result, err)
	}
	vip, err := client.VerifyAccount(context.Background(), AccountVerifyRequest{Source: "netease", Cookie: "MUSIC_U=test"})
	if err != nil || !vip {
		t.Fatalf("vip = %v, err=%v", vip, err)
	}
}
