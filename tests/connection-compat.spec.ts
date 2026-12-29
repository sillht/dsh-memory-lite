import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { parse } from 'yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, inject } from '../src/index.ts'

interface InsertEntry {
  insert?: Array<{ id?: string; name?: string }>
  id?: string
}

const patch: InsertEntry[] = parse(
  readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'),
)

const originalDshHome = process.env.DSH_HOME
const tempHomes: string[] = []

function isolatedHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-compat-'))
  tempHomes.push(root)
  process.env.DSH_HOME = root
  return root
}

afterEach(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  while (tempHomes.length > 0) {
    rmSync(tempHomes.pop()!, { recursive: true, force: true })
  }
})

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

async function failedChildMessages(ctx: Context): Promise<string[]> {
  const failures: string[] = []
  for (const runtime of ctx.registry.values()) {
    for (const child of runtime.fibers) {
      if (child.state === 3) {
        try { await child.await() } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error))
        }
      }
    }
  }
  return failures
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

  it('mounts real dsh-memory cleanly when connection is ready before async webServer startup', async () => {
    isolatedHome()
    const ctx = new Context()
    const routes = new Set<string>()
    try {
      await ctx.plugin({
        apply(provider: Context) {
          provider.provide('credentials', {})
          provider.provide('webStartup', { trustedHosts: [] })
          provider.provide('connection:authentication', {})
        },
      })
      await ctx.plugin({
        inject: ['webStartup', 'connection:authentication'],
        apply(provider: Context) {
          new ConnectionFixture(provider)
        },
      })
      const fiber = ctx.plugin({ inject, apply })
      await fiber.await()

      expect(await failedChildMessages(ctx)).toEqual([])
      expect(ctx.get('memoryStore')).toBeDefined()
      expect([...routes]).toEqual([])

      // Mirror dsh-host-webserver finishing its async listen() after Connection is already ready.
      await ctx.plugin({
        apply(provider: Context) {
          provider.provide('webServer', {
            register(route: { path: string }) {
              routes.add(route.path)
              return () => { routes.delete(route.path) }
            },
          })
        },
      }).await()
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(await failedChildMessages(ctx)).toEqual([])
      expect([...routes]).toEqual(['/memory'])

      await fiber.dispose()
      expect(routes.size).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('loads real dsh-memory cleanly in headless mode without connection or webServer', async () => {
    isolatedHome()
    const ctx = new Context()
    try {
      const fiber = ctx.plugin({ inject, apply })
      await fiber.await()
      expect(await failedChildMessages(ctx)).toEqual([])
      expect(ctx.get('memoryStore')).toBeDefined()
      await fiber.dispose()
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
