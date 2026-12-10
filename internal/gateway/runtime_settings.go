package gateway

import (
	"encoding/json"
	"io"
	"net/http"

	"github.com/sunqirui1987/xhub/internal/gateway/usagespool"
	"github.com/sunqirui1987/xhub/internal/runtimeconfig"
	"github.com/sunqirui1987/xhub/internal/util"
)

// runtimeSettingsModule 注册管理员运行设置读写；s 为当前实例，不提供数据面凭据或部署操作。
func runtimeSettingsModule(s *Server) util.Module {
	return util.Bind("runtime-settings", func(reg util.Registrar) {
		reg.Handle("GET /admin/runtime-settings", s.runtimeSettingsHTTP)
		reg.Handle("PUT /admin/runtime-settings", s.runtimeSettingsHTTP)
	})
}

// runtimeSettingsHTTP 读取/完整替换系统默认；仅平台管理员，写入前验证整个对象，无部分更新。
// w/r 为管理请求，响应包含已保存覆盖和本实例生效值；已有请求继续用各自快照，保存不重启或删除账单。
func (s *Server) runtimeSettingsHTTP(w http.ResponseWriter, r *http.Request) {
	if s.requireManage(w, r) == nil {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	settings, stored, err := runtimeconfig.Load(s.Store)
	if err != nil && r.Method != http.MethodPut {
		util.WriteError(w, 503, "runtime_settings_unavailable", "runtimeSettings.unavailable")
		return
	}
	config, enabled, configErr := usageSpoolConfig()
	limit, recordBytes, entries := config.MaxBytes, config.MaxRecordBytes, config.MaxEntries
	if limit == 0 {
		limit = usagespool.DefaultBytes
	}
	if recordBytes == 0 {
		recordBytes = usagespool.DefaultRecordBytes
	}
	if entries == 0 {
		entries = usagespool.DefaultEntries
	}
	if s.usageSpool != nil {
		limit, recordBytes, entries = s.usageSpool.Limits()
	}
	if r.Method == http.MethodPut {
		var raw any
		d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		d.UseNumber()
		if d.Decode(&raw) != nil {
			util.WriteError(w, 400, "runtime_settings_invalid", "runtimeSettings.invalid")
			return
		}
		var tail any
		if d.Decode(&tail) != io.EOF {
			util.WriteError(w, 400, "runtime_settings_invalid", "runtimeSettings.invalid")
			return
		}
		settings, err = runtimeconfig.Decode(raw)
		if err != nil || (settings.UsageSpoolMaxBytes != nil && *settings.UsageSpoolMaxBytes < recordBytes) {
			util.WriteError(w, 400, "runtime_settings_invalid", "runtimeSettings.invalid")
			return
		}
		if s.Store == nil || s.Store.PutConfig(runtimeconfig.Namespace, runtimeconfig.Key, settings) != nil {
			util.WriteError(w, 503, "runtime_settings_unavailable", "runtimeSettings.unavailable")
			return
		}
		stored = true
	}
	source := "startup"
	if settings.UsageSpoolMaxBytes != nil {
		limit = *settings.UsageSpoolMaxBytes
		source = "system"
	}
	var status *usagespool.Status
	available := enabled && configErr == nil && s.usageSpoolErr == nil && s.usageSpool != nil
	if available {
		current, statusErr := s.usageSpool.Status()
		if statusErr == nil {
			status = &current
			available = current.Healthy
		} else {
			available = false
		}
	}
	util.WriteJSON(w, 200, map[string]any{
		"settings": settings, "stored": stored, "retry_policy": settings.EffectivePolicy(),
		"spool": map[string]any{"enabled": enabled, "available": available, "max_bytes": limit, "record_bytes": recordBytes, "max_entries": entries, "empty_capacity": min(limit/recordBytes, int64(entries)), "source": source, "status": status},
	})
}
