/** 可安全回報給工具呼叫端的業務錯誤。 */
export class GraphError extends Error {}
/** 更新前發現節點內容已變更。 */
export class GraphConflictError extends GraphError {}
