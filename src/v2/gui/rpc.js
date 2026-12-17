"use strict"

const RPC_ID = "opencode-codex-memory"

function errorMessage(response, method) {
  const body = response?.json
  const detail = body?.error?.message ?? body?.error ?? body?.message
  return (
    (typeof detail === "string" && detail) ||
    response?.error ||
    response?.text ||
    `Memory RPC ${method} failed${response?.status ? ` (HTTP ${response.status})` : ""}.`
  )
}

/** Unwrap the HTTP RPC envelope used by OpenCode: { output: ... }. */
function unwrapResponse(response, method) {
  if (!response?.ok) throw new Error(errorMessage(response, method))
  const body = response.json
  if (!body || typeof body !== "object" || !Object.prototype.hasOwnProperty.call(body, "output")) {
    throw new Error(`Memory RPC ${method} returned an invalid response envelope.`)
  }
  return body.output
}

function createRpc(Server) {
  return async function rpc(method, input = {}, timeout = 10, directory) {
    const resolvedDirectory = typeof directory === "function" ? directory() : directory
    const response = await Server.RpcAsync(RPC_ID, method, input, {
      server: "local",
      timeout,
      ...(resolvedDirectory ? { directory: resolvedDirectory } : {}),
    })
    return unwrapResponse(response, method)
  }
}

module.exports = { RPC_ID, createRpc, errorMessage, unwrapResponse }
