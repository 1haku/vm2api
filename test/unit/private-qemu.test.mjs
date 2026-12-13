import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cragDockerSandboxArgs, nativeSlotSandboxNeedsRecreate } from '../../src/lib/vm/vm-runtime.mjs'

test('private QEMU is restricted to one local ARM64 Docker slot and rejects stale profiles and binaries', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qemu-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const vm = { id: 'selected', dataplane: 'crag', crag_kernel_version: 'v2' }
  const opts = { arch: 'arm64', qemuDir: dir, userNamespaceRestricted: true }
  const base = cragDockerSandboxArgs(vm, {}, opts)
  fs.writeFileSync(path.join(dir, 'slot'), 'selected\n')
  for (const other of [{ id: 'other' }, { runtime: { type: 'kvm' } }, { node_id: 'remote' }])
    assert.deepEqual(cragDockerSandboxArgs({ ...vm, ...other }, {}, opts), base)
  assert.deepEqual(cragDockerSandboxArgs(vm, {}, { ...opts, arch: 'x64' }), base)
  const profile = JSON.parse(fs.readFileSync(new URL('../../src/lib/vm/crag-v2-seccomp.json', import.meta.url)))
  const set = () => fs.writeFileSync(path.join(dir, 'seccomp.json'), JSON.stringify(profile))
  const recreate = (slot) => nativeSlotSandboxNeedsRecreate({
    init: true, securityOpts: ['no-new-privileges', 'apparmor=vm2api-crag-docker', 'seccomp=' + JSON.stringify(profile)],
  }, slot, {}, opts)
  set()
  assert.equal(recreate(vm), true)
  assert.throws(() => cragDockerSandboxArgs(vm, {}, opts), /profile does not match/)
  profile.syscalls.push({ names: ['mount'], action: 'SCMP_ACT_ALLOW', args: [{ index: 3, value: 14, op: 'SCMP_CMP_EQ' }] })
  set()
  assert.equal(recreate(vm), false)
  assert.equal(recreate({ ...vm, id: 'other' }), true)
  fs.writeFileSync(path.join(dir, 'private-start'), 'wrong')
  assert.throws(() => cragDockerSandboxArgs(vm, {}, opts), /Unexpected private QEMU artifact/)
})
