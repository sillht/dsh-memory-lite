import { readFileSync } from 'node:fs'
import { Context, Service } from '@deepseek-ai/cordis'
import { parse } from 'yaml'
import { describe, expect, it } from 'vitest'

interface InsertEntry {
  insert?: Array<{ id?: string; name?: string }>
  id?: string
}

const patch: InsertEntry[] = parse(
  readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'),
)

/** Mirrors DSH 0.4 Connection's caller-owned webServer lookup via owner.get('webServer').
 * Real DSH composition is additionally checked by scripts/check-memory-rpc.mjs.
 */
class ConnectionFixture extends Service {
  constructor(ctx: Context) { super(ctx, 'connection') }

  get rpc() {
    return {
      handle: (channel: string) => {
        const owner = this.ctx as Context
        const webServer = owner.get('webServer') as { register(route: { path: string }): () => void } | undefined
        if (!webServer) throw new Error('missing webServer service on caller context')
        return owner.effect(() => webServer.register({ path: channel }))
      },
    }
  }
}

describe('Web Connection compatibility (DSH 0.4+)', () => {
  it('inserts only dsh-memory without overriding the standard connection row', () => {
    expect(patch).toEqual([
      {
        insert: [
          {
            id: 'dsh-memory',
            name: '@sillht/dsh-memory-lite',
          },
        ],
      },
    ])
    expect(patch.find(entry => entry.id === 'connection')).toBeUndefined()
  })

  it('registers and disposes /memory using the caller-owned webServer service', async () => {
    const ctx = new Context()
    const routes = new Set<string>()
    try {
      await ctx.plugin({
        apply(provider: Context) {
          provider.provide('credentials', {})
          provider.provide('webStartup', { trustedHosts: [] })
          provider.provide('connection:authentication', {})
          provider.provide('webServer', {
            register(route: { path: string }) {
              routes.add(route.path)
              return () => { routes.delete(route.path) }
            },
          })
        },
      })
      await ctx.plugin({
        inject: ['webStartup', 'connection:authentication'],
        apply(provider: Context) {
          new ConnectionFixture(provider)
        },
      })
      const consumer = ctx.plugin({
        inject: ['connection', 'webServer'],
        apply(client: Context) {
          client.effect(() => client.connection.rpc.handle('/memory', async () => ({ ok: true, value: null })))
        },
      })
      await consumer.await()
      expect([...routes]).toEqual(['/memory'])
      await consumer.dispose()
      expect(routes.size).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('DSH 0.4 manifest and runtime import compatibility', () => {
  it('declares engines.dsh for 0.4+ (<1.0.0-0), Node 24/26, Cordis 4.3, and React 18/19 without bundling DSH runtime packages', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as {
      engines?: Record<string, string>
      peerDependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect(manifest.engines?.dsh).toBe('>=0.4.0-rc.1 <1.0.0-0')
    expect(manifest.engines?.node).toBe('^24.22.3 || >=26.13.1')
    expect(manifest.peerDependencies?.react).toBe('^18.2.0 || ^19.0.0')
    expect(manifest.peerDependencies?.['@deepseek-ai/cordis']).toBe('^4.3.0')
    expect(Object.keys(manifest.devDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/dsh-'))).toEqual([])
  })

  it('imports foldSurface from @deepseek-ai/dsh-session-store instead of @deepseek-ai/dsh-session', () => {
    const evidenceSource = readFileSync(new URL('../src/consolidation-evidence.ts', import.meta.url), 'utf8')
    expect(evidenceSource).toContain("import { foldSurface } from '@deepseek-ai/dsh-session-store'")
    expect(evidenceSource).not.toMatch(/import\s*\{[^}]*foldSurface[^}]*\}\s*from\s*['"]@deepseek-ai\/dsh-session['"]/u)
  })
})
