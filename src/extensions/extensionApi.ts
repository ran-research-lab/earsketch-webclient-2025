// Lets an extension add functions to the EarSketch API.
//
// An extension lists its functions in its manifest (`api_functions`) and asks for the
// `provideApiFunctions` permission. When a student's script calls one of them, the call is sent to the
// extension's panel, and the script waits for the extension's answer:
//
//   EarSketch → extension: { messageType: "scriptRunStarted", runId }
//   EarSketch → extension: { messageType: "apiCall", id, runId, fn, args }
//   extension → EarSketch: { messageType: "apiResult", id, result } or { messageType: "apiResult", id, error }
//
// Extension functions return a value to the script but cannot change the song (DAW data).
import { API_FUNCTIONS } from "../api/api"
import store from "../reducers"
import { ExtensionApiFunction, selectExtensionApiFunctions, selectExtensionName, selectExtensionPermissions } from "./extensionState"

export const PROVIDE_API_FUNCTIONS_PERMISSION = "provideApiFunctions"

// How long a script waits for the extension to answer one call.
const CALL_TIMEOUT_MS = 10000

// Names an extension may not take: Python and JavaScript keywords and common built-ins.
const RESERVED_NAMES = new Set([
    "and", "as", "assert", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
    "def", "default", "del", "delete", "do", "elif", "else", "enum", "except", "export", "extends", "False", "false",
    "finally", "for", "from", "function", "global", "if", "import", "in", "instanceof", "is", "lambda", "let",
    "new", "None", "nonlocal", "not", "null", "or", "pass", "print", "raise", "return", "super", "switch", "this",
    "throw", "True", "true", "try", "typeof", "var", "void", "while", "with", "yield",
    "dict", "input", "int", "len", "list", "range", "str", "prompt", "console", "Math", "MIX_TRACK", "MASTER_TRACK",
])

/** Whether an extension may add a function with this name: a valid identifier that is not already taken. */
export function isAllowedApiFunctionName(name: string) {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !(name in API_FUNCTIONS) && !RESERVED_NAMES.has(name)
}

/** Keep only well-formed function declarations from a manifest. */
export function parseApiFunctions(declared: unknown): ExtensionApiFunction[] {
    if (!Array.isArray(declared)) return []
    const functions: ExtensionApiFunction[] = []
    for (const item of declared) {
        if (typeof item?.name !== "string" || !isAllowedApiFunctionName(item.name)) continue
        if (functions.some(f => f.name === item.name)) continue
        functions.push({
            name: item.name,
            parameters: Array.isArray(item.parameters) ? item.parameters.filter((p: unknown) => typeof p === "string") : [],
            description: typeof item.description === "string" ? item.description : "",
        })
    }
    return functions
}

/** The functions the loaded extension adds to the API, if it has permission to. */
export function getExtensionApiFunctions(): ExtensionApiFunction[] {
    const state = store.getState()
    if (!selectExtensionPermissions(state).includes(PROVIDE_API_FUNCTIONS_PERMISSION)) return []
    return selectExtensionApiFunctions(state).filter(f => isAllowedApiFunctionName(f.name))
}

interface Connection {
    getWindow: () => Window | null | undefined
    origin: string
}

interface PendingCall {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: number
}

let connection: Connection | null = null
let runId = 0
let nextCallId = 1
const pendingCalls = new Map<number, PendingCall>()

function rejectPendingCalls(message: string) {
    for (const call of pendingCalls.values()) {
        window.clearTimeout(call.timer)
        call.reject(new Error(message))
    }
    pendingCalls.clear()
}

/** Called by the extension panel: where to send calls. Returns a function that disconnects. */
export function connectExtension(getWindow: Connection["getWindow"], origin: string) {
    const current = { getWindow, origin }
    connection = current
    return () => {
        if (connection === current) {
            connection = null
            rejectPendingCalls("The extension was closed before it answered.")
        }
    }
}

function postToExtension(message: object) {
    const target = connection?.getWindow()
    if (!connection || !target) return false
    target.postMessage(JSON.stringify(message), connection.origin)
    return true
}

/** Tell the extension a new script run is starting, so it can forget the previous run's calls. */
export function beginScriptRun() {
    runId++
    if (getExtensionApiFunctions().length > 0) {
        postToExtension({ messageType: "scriptRunStarted", runId })
    }
}

/** Send a call from a student's script to the extension and wait for its answer. */
export function callExtensionFunction(name: string, args: unknown[]): Promise<unknown> {
    const extensionName = selectExtensionName(store.getState()) || "extension"
    return new Promise((resolve, reject) => {
        const id = nextCallId++
        const timer = window.setTimeout(() => {
            pendingCalls.delete(id)
            reject(new Error(`The ${extensionName} extension did not answer ${name}() in time.`))
        }, CALL_TIMEOUT_MS)
        pendingCalls.set(id, { resolve, reject, timer })
        if (!postToExtension({ messageType: "apiCall", id, runId, fn: name, args })) {
            window.clearTimeout(timer)
            pendingCalls.delete(id)
            reject(new Error(`${name}() needs the ${extensionName} extension. Load it from the Extensions menu and run again.`))
        }
    })
}

/** Handle an extension's answer to a call. */
export function handleApiResult(data: { id?: unknown, result?: unknown, error?: unknown }) {
    const call = typeof data.id === "number" ? pendingCalls.get(data.id) : undefined
    if (!call) return
    window.clearTimeout(call.timer)
    pendingCalls.delete(data.id as number)
    if (typeof data.error === "string") {
        call.reject(new Error(data.error))
    } else {
        // `null` rather than `undefined`, so Python sees `None`.
        call.resolve(data.result ?? null)
    }
}
