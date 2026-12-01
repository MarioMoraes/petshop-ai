import { describe, expect, it } from 'vitest'
import { assertTestDatabase } from '../src/testing.js'

const local = 'postgresql://u:p@localhost:5432/petshop_test'

describe('trava do banco de teste', () => {
  it('quando o banco não começa com petshop_test, então a suíte aborta', () => {
    expect(() => assertTestDatabase('petshop', [local])).toThrow(/petshop_test/)
  })

  it('quando o host não é local, então a suíte aborta', () => {
    expect(() =>
      assertTestDatabase('petshop_test', ['postgresql://u:p@db.exemplo.com:5432/petshop_test']),
    ).toThrow(/não é local/)
  })

  it('quando o banco é petshop_test* em localhost ou no serviço do CI, então passa', () => {
    expect(() =>
      assertTestDatabase('petshop_test_gateway', [local, 'postgresql://u:p@postgres:5432/x']),
    ).not.toThrow()
  })
})
