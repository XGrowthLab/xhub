import { createApiClient } from "./client";

export interface CcSwitchModel {
  id: string;
  endpoints?: Array<{ endpoint_id: string }>;
}

/** 读取指定虚拟密钥授权的公开模型及端点。root 为弹窗解析出的绝对网关根地址，secret 仅放在鉴权头。
 * 返回模型列表；仅用于导入弹窗，允许关闭时取消。校验请求拒绝重定向且禁用缓存，不保存或输出密钥。
 */
export async function ccSwitchModels(root: string, keyId: string, secret: string, signal: AbortSignal): Promise<CcSwitchModel[]> {
  const client = createApiClient({
    getBaseUrl: () => root,
    /** 距离真实传输最近处固定校验请求选项；转发输入与中止信号，返回响应 Promise。 */
    fetchImpl: (input, init) => {
      const options: RequestInit = { ...init, redirect: "error", cache: "no-store", credentials: "omit" };
      return fetch(input, options);
    },
  });
  const response = await client.get<{ data: CcSwitchModel[]; key_id?: string }>("/model/available", {
    accessToken: secret,
    query: { key_id: keyId },
    signal,
  });
  if (response?.key_id !== keyId || !Array.isArray(response.data)) {
    throw new Error("Missing key validation in the model discovery response");
  }
  return response.data;
}
