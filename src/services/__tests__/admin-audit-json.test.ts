import express from 'express'
import request from 'supertest'
import adminAuditController from '../../controllers/admin-audit.controller'
import { globalErrorHandler } from '../../middleware/error.middleware'
import { prisma } from '../database/prisma.service'

jest.mock('../database/prisma.service', () => ({
  prisma: { $queryRaw: jest.fn() },
}))

const app = express()
// Exercise the real controller, service and Express JSON boundary; auth is unchanged.
app.get('/api/v1/admin/audit-logs', adminAuditController.listAuditLogs)
app.use(globalErrorHandler)

const queryRaw = prisma.$queryRaw as jest.Mock
const createdAt = new Date('2026-12-06T04:08:38.149Z')

/** Represent a PostgreSQL bigint audit row returned by Prisma raw SQL. */
function auditRow(id: bigint): Record<string, unknown> {
  return {
    id, admin_id: 7, admin_name: 'QA Admin',
    action_type: 'feature_flag.update', target_resource: 'feature_flags',
    target_id: 'futureLetterEntry', old_value: { stage: 'off' },
    new_value: { stage: 'off' }, ip_address: '127.0.0.1',
    user_agent: 'audit-regression', created_at: createdAt,
  }
}

beforeEach(() => queryRaw.mockReset())

describe('audit list JSON response with PostgreSQL bigint IDs', () => {
  it('returns the persisted audit as a numeric ID rather than failing JSON serialization', async () => {
    queryRaw.mockResolvedValueOnce([{ count: 1n }]).mockResolvedValueOnce([auditRow(861n)])
    const response = await request(app).get('/api/v1/admin/audit-logs?search=futureLetterEntry').expect(200)
    expect(response.body.success).toBe(true)
    expect(response.body.data).toEqual({
      total: 1,
      items: [{
        id: 861, adminId: 7, adminName: 'QA Admin', actionType: 'feature_flag.update',
        targetResource: 'feature_flags', targetId: 'futureLetterEntry',
        oldValue: { stage: 'off' }, newValue: { stage: 'off' },
        ipAddress: '127.0.0.1', userAgent: 'audit-regression', createdAt: '2026-12-06T04:08:38.149Z',
      }],
    })
  })

  it('keeps an empty audit list readable', async () => {
    queryRaw.mockResolvedValueOnce([{ count: 0n }]).mockResolvedValueOnce([])
    const response = await request(app).get('/api/v1/admin/audit-logs').expect(200)
    expect(response.body.data).toEqual({ total: 0, items: [] })
  })

  it('preserves the largest exactly representable audit ID and count', async () => {
    const max = BigInt(Number.MAX_SAFE_INTEGER)
    queryRaw.mockResolvedValueOnce([{ count: max }]).mockResolvedValueOnce([auditRow(max)])
    const response = await request(app).get('/api/v1/admin/audit-logs').expect(200)
    expect(response.body.data.total).toBe(9007199254740991)
    expect(response.body.data.items[0].id).toBe(9007199254740991)
  })

  it.each([9007199254740992n, 9007199254740993n])('does not silently round an out-of-range ID %s', async id => {
    queryRaw.mockResolvedValueOnce([{ count: 1n }]).mockResolvedValueOnce([auditRow(id)])
    const response = await request(app).get('/api/v1/admin/audit-logs').expect(500)
    expect(response.body.success).toBe(false)
    expect(response.body.error.message).toBe('稽核資料超出可安全傳輸的整數範圍')
    expect(response.body.data).toBeNull()
  })

  it('does not silently round an out-of-range total', async () => {
    queryRaw.mockResolvedValueOnce([{ count: 9007199254740993n }]).mockResolvedValueOnce([])
    const response = await request(app).get('/api/v1/admin/audit-logs').expect(500)
    expect(response.body.error.message).toBe('稽核資料超出可安全傳輸的整數範圍')
    expect(response.body.data).toBeNull()
  })
})
