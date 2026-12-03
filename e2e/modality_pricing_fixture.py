"""文本/音频分价的隔离浏览器夹具；只提供合成价格和用量，不访问真实供应商。"""
from __future__ import annotations

import json
import uuid


def modality_market_model() -> dict:
    """返回单档文本/音频分别报价的全新目录对象，供本地市场 GET 在显式开关下追加。

    无参数；返回值按百万 Token 报价，不修改共享状态，也不声称是任何真实型号的官方价。
    """
    model = {
        # 沿用内置型号身份与同价四维报价，以覆盖旧部署回落内置目录却缺少冻结快照的升级边界。
        "id": "google/gemini-3.1-flash-lite", "name": "e2e-market-modality-text",
        "issuer": {"name": "Google"}, "support_api_protocols": ["openai"],
        "architecture": {"input_modalities": ["text", "audio"], "output_modalities": ["text"]},
        "model_constraints": {"context_length": 1000000, "max_completion_tokens": 64000},
        "pricing_rules_v2": [{"input_range": [0, 1000000], "output_range": [0, 64000], "details_v2": {
            key: {"unit_name": "token", "unit_size": 1000000, "unit_price_usd": value}
            for key, value in {"t_input": .25, "a_input": .5, "output": 1.5}.items()
        }}],
    }
    model["pricing_rules_v2"][0]["details_v2"]["web_search_req"] = {
        "unit_name": "time", "unit_size": 1, "unit_price_usd": .014,
    }
    return model


def serve_modality_pricing(handler, request: dict) -> bool:
    """为专属上游模型返回确定性 Chat JSON/SSE；参数为 HTTP Handler 和请求正文，返回是否已处理。

    浏览器和本地 HTTP 单元测试调用；英文提示词选择正常、缺失/冲突计量和明确 400。
    非专属模型完全跳过；非法协议/提示词返回 400，调用不持久化状态，测试进程结束关闭服务。
    """
    if request.get("model") != "e2e-modality-upstream":
        return False
    messages = request.get("messages", [])
    prompt = messages[-1].get("content") if messages else None
    scenarios = {"text", "missing-details", "audio-usage", "image-usage", "partial-text",
                 "unknown-modality", "cached-text", "requested-audio", "failure"}
    prefix = "Verify modality pricing: "
    scenario = prompt[len(prefix):-1] if isinstance(prompt, str) and prompt.startswith(prefix) and prompt.endswith(".") else ""
    if handler.path != "/v1/chat/completions" or scenario not in scenarios or scenario == "failure":
        handler._response(400, json.dumps({"error": {"type": "invalid_request_error", "message": "Modality fixture rejected this request."}}).encode(), "application/json")
        return True
    details = {"text_tokens": 40}
    if scenario == "audio-usage":
        details["audio_tokens"] = 1
    elif scenario == "image-usage":
        details["image_tokens"] = 1
    elif scenario == "partial-text":
        details["text_tokens"] = 39
    elif scenario == "unknown-modality":
        details["other_tokens"] = 1
    elif scenario == "cached-text":
        details["cached_tokens"] = 1
    usage = {"prompt_tokens": 40, "completion_tokens": 2, "total_tokens": 42}
    if scenario != "missing-details":
        usage["prompt_tokens_details"] = details
    identifier = "modality-" + uuid.uuid4().hex
    common = {"id": identifier, "model": request["model"]}
    answer = "modality-pricing-verified"
    if request.get("stream"):
        handler._sse([
            {**common, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"role": "assistant", "content": answer}, "finish_reason": None}]},
            {**common, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": usage},
            "[DONE]",
        ])
    else:
        handler._json({**common, "object": "chat.completion", "choices": [{"index": 0, "message": {"role": "assistant", "content": answer}, "finish_reason": "stop"}], "usage": usage})
    return True
