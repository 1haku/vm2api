import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'

type Picture = { id: string; master: string; thumb: string }

async function exchange(payload: object, signal: AbortSignal) {
  const response = await fetch('/api/panel/login/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify(payload),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error?.message || '验证服务暂不可用')
  return result && typeof result === 'object' && 'data' in result && result.data
    ? result.data
    : result
}

export function LoginVerification({
  username,
  onChange,
}: {
  username: string
  onChange: (ready: boolean, token: string) => void
}) {
  const notify = useRef(onChange)
  notify.current = onChange
  const [retry, setRetry] = useState(0)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [picture, setPicture] = useState<Picture | null>(null)
  const [angle, setAngle] = useState(0)
  const [sending, setSending] = useState(false)
  const controller = useRef<AbortController | null>(null)

  const expiry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  function verified(token: string) {
    clearTimeout(expiry.current)
    notify.current(true, token)
    setMessage('验证通过')
    expiry.current = setTimeout(() => {
      notify.current(false, '')
      setMessage('')
      setError('验证已过期，请重新验证')
    }, 290000)
  }

  useEffect(() => {
    const ctrl = new AbortController()
    controller.current = ctrl
    let worker: Worker | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    notify.current(false, '')
    setError('')
    setPicture(null)
    setAngle(0)
    setSending(false)
    setMessage('')
    const fail = (err: unknown) => {
      if (ctrl.signal.aborted) return
      if (deadline) clearTimeout(deadline)
      worker?.terminate()
      setMessage('')
      setError(err instanceof Error ? err.message : '验证失败，请重试')
    }
    async function start() {
      try {
        setMessage('正在验证…')
        const puzzle = await exchange({ username, step: 'start' }, ctrl.signal)
        if (ctrl.signal.aborted) return
        if (puzzle.enabled === false) {
          setMessage('')
          notify.current(true, '')
          return
        }
        if (!window.crypto?.subtle)
          throw new Error('浏览器需要通过 HTTPS 或 localhost 完成验证')
        worker = new Worker(new URL('./login-pow.worker.ts', import.meta.url), {
          type: 'module',
        })
        deadline = setTimeout(() => fail(new Error('验证超时，请重试')), 90000)
        worker.onerror = () => fail(new Error('无法运行验证，请重试'))
        worker.onmessage = async ({ data }) => {
          if (deadline) clearTimeout(deadline)
          worker?.terminate()
          if (ctrl.signal.aborted) return
          try {
            if (!Number.isInteger(data)) throw new Error('验证未完成，请重试')
            const result = await exchange(
              { username, step: 'pow', id: puzzle.id, number: data },
              ctrl.signal
            )
            if (ctrl.signal.aborted) return
            if (typeof result.token === 'string' && result.token) {
              verified(result.token)
            } else if (result.master && result.thumb && result.id) {
              setPicture(result)
              setMessage('')
            } else throw new Error('验证响应异常，请重试')
          } catch (err) {
            fail(err)
          }
        }
        worker.postMessage(puzzle)
      } catch (err) {
        fail(err)
      }
    }
    if (username.trim()) timer = setTimeout(() => void start(), 650)
    return () => {
      ctrl.abort()
      clearTimeout(expiry.current)
      clearTimeout(timer)
      clearTimeout(deadline)
      worker?.terminate()
    }
  }, [username, retry])

  async function submitAngle() {
    const signal = controller.current?.signal
    if (!signal || !picture || sending) return
    setSending(true)
    try {
      const result = await exchange(
        { username, step: 'image', id: picture.id, angle },
        signal
      )
      if (signal.aborted) return
      if (typeof result.token !== 'string' || !result.token)
        throw new Error('验证失败，请重试')
      verified(result.token)
    } catch (err) {
      if (!signal.aborted)
        setError(err instanceof Error ? err.message : '验证失败，请重试')
    } finally {
      if (!signal.aborted) {
        setPicture(null)
        setSending(false)
      }
    }
  }
  if (picture)
    return (
      <div className='space-y-2'>
        <label htmlFor='login-angle'>旋转中心图案，使它与外圈对齐</label>
        <div className='relative mx-auto size-44'>
          <img src={picture.master} className='size-full' alt='外圈参考图' />
          <img
            src={picture.thumb}
            className='absolute top-1/2 left-1/2'
            style={{
              width: `${(130 / 220) * 100}%`,
              transform: `translate(-50%, -50%) rotate(${-angle}deg)`,
            }}
            alt='可旋转的中心图案'
          />
        </div>
        <input
          id='login-angle'
          type='range'
          min={0}
          max={359}
          value={angle}
          className='w-full'
          onChange={(event) => setAngle(Number(event.target.value))}
        />
        <Button
          type='button'
          variant='outline'
          disabled={sending}
          onClick={() => void submitAngle()}
        >
          确认图案
        </Button>
      </div>
    )
  if (error)
    return (
      <div className='space-y-1'>
        <p role='alert' className='text-sm text-destructive'>
          {error}
        </p>
        <Button
          type='button'
          variant='outline'
          onClick={() => setRetry((n) => n + 1)}
        >
          重新验证
        </Button>
      </div>
    )
  return message ? (
    <p role='status' className='text-sm text-muted-foreground'>
      {message}
    </p>
  ) : null
}
