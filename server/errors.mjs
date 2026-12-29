export class Problem extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}
export function check(value, message, status = 422, code = 'INVALID') {
  if (!value) throw new Problem(status, code, message)
}
export function current(entity, revision) {
  check(entity, '对象不存在', 404, 'NOT_FOUND')
  check(entity.revision === revision, '状态已更新，请按最新状态操作', 409, 'REVISION_CONFLICT')
}
