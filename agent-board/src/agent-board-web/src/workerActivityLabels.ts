export function workerActivityLabel(kind: string): string {
  switch (kind) {
    case 'agentMessage': return 'Assistant message'
    case 'commandExecution': return 'Command'
    case 'mcpToolCall': return 'MCP tool'
    case 'dynamicToolCall': return 'Tool'
    case 'fileChange': return 'File change'
    case 'webSearch': return 'Web search'
    case 'status': return 'Status'
    // Unknown protocol values must not become user-facing labels.
    default: return 'Other activity'
  }
}
