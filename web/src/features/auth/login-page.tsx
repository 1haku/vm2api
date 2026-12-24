import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { consoleEntry } from '@/config/nav'
import { Eye, EyeOff, LogIn, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { Logo } from '@/assets/logo'
import { useAuthStore } from '@/stores/auth-store'
import { ApiError, loginRequest, loginTotpRequest } from '@/lib/api'
import { resetPanelQuerySession } from '@/lib/query-session'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSlot,
} from '@/components/ui/input-otp'
import { Label } from '@/components/ui/label'
import { ThemeSwitch } from '@/components/theme-switch'
import { LoginVerification } from './login-verification'
import { usableRedirect } from './sign-in-destination'

const OTP_SLOTS = [0, 1, 2, 3, 4, 5]

/** Standalone sign-in page. */
export function LoginPage() {
  const search = useSearch({ from: '/login' })
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const signIn = useAuthStore((s) => s.signIn)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  // 两步验证：密码通过后留在本页输验证码，密码不再重发。
  const [challenge, setChallenge] = useState('')
  const [code, setCode] = useState('')
  const [recoveryMode, setRecoveryMode] = useState(false)
  const [verification, setVerification] = useState({ ready: false, token: '' })
  const [attempt, setAttempt] = useState(0)
  const needsCode = !!challenge

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = `${needsCode ? '两步验证' : '登录'} · vm2api`
    }
  }, [needsCode])

  function resetVerification() {
    setVerification({ ready: false, token: '' })
    setAttempt((n) => n + 1)
  }

  async function completeSignIn(result: { token: string; user: string }) {
    signIn(result.token, result.user)
    // Cancel in-flight prefetches and drop all previous account caches before navigating.
    await resetPanelQuerySession(queryClient)
    // Before anything is awaited: a deep link navigates away right below, so the toast has to come first.
    toast.success('登录成功')
    const next = usableRedirect(search.redirect?.replace(/^#/, ''))
    if (next && !next.includes('\\')) {
      await navigate({ href: next })
      return
    }
    await navigate({ to: consoleEntry() })
  }

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (pending || !verification.ready) return
    setError('')
    setPending(true)
    try {
      const result = await loginRequest({
        username: username.trim(),
        password,
        captchaToken: verification.token || undefined,
      })
      if (result.kind === 'totp') {
        setPassword('')
        setChallenge(result.challenge)
        setCode('')
        setRecoveryMode(false)
        resetVerification()
        return
      }
      await completeSignIn(result)
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败')
      resetVerification()
    } finally {
      setPending(false)
    }
  }

  async function submitCode(value: string) {
    const entered = value.trim()
    if (!entered || pending || (!recoveryMode && !/^\d{6}$/.test(entered)))
      return
    setError('')
    setPending(true)
    try {
      await completeSignIn(
        await loginTotpRequest({
          challenge,
          code: entered,
          username: username.trim(),
        })
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : '验证失败')
      setCode('')
      // A spent or expired challenge can never succeed: go back to the
      // password step instead of leaving the user typing into a dead one.
      if (
        err instanceof ApiError &&
        [
          'totp_challenge_expired',
          'totp_challenge_invalid',
          'totp_not_enabled',
        ].includes(err.code)
      ) {
        setChallenge('')
        setRecoveryMode(false)
        resetVerification()
      }
    } finally {
      setPending(false)
    }
  }

  function backToPassword() {
    setChallenge('')
    setCode('')
    setRecoveryMode(false)
    setError('')
    resetVerification()
  }

  return (
    <div className='welcome-theme relative flex min-h-svh flex-col overflow-hidden bg-background text-foreground'>
      <div
        aria-hidden
        className='pointer-events-none absolute inset-0 opacity-20 dark:opacity-[0.08]'
        style={{
          background: [
            'radial-gradient(ellipse 50% 45% at 30% 30%, oklch(0.72 0.18 250 / 70%) 0%, transparent 70%)',
            'radial-gradient(ellipse 40% 40% at 75% 70%, oklch(0.70 0.12 280 / 50%) 0%, transparent 70%)',
          ].join(', '),
        }}
      />

      <header className='relative flex h-16 items-center justify-between px-6'>
        <div className='flex items-center gap-2.5'>
          <span className='grid size-7 place-items-center rounded-lg bg-foreground text-background'>
            <Logo aria-hidden className='size-4' />
          </span>
          <span className='text-sm font-semibold tracking-tight'>vm2api</span>
        </div>
        <ThemeSwitch />
      </header>

      <main
        id='main-content'
        tabIndex={-1}
        className='relative flex flex-1 items-center justify-center px-6 pb-20 outline-none'
      >
        <div className='welcome-fade-up w-full max-w-[22rem]'>
          <h1 className='text-xl font-semibold tracking-tight'>
            {needsCode ? '两步验证' : '登录控制台'}
          </h1>

          {needsCode ? (
            <form
              className='mt-8 space-y-4'
              onSubmit={(event) => {
                event.preventDefault()
                void submitCode(code)
              }}
            >
              <div className='space-y-2'>
                <Label htmlFor='login-totp'>
                  {recoveryMode ? '恢复码' : '验证器验证码'}
                </Label>
                {recoveryMode ? (
                  <Input
                    id='login-totp'
                    className='h-10 rounded-lg font-mono tracking-widest'
                    allowAutofill
                    required
                    autoComplete='one-time-code'
                    autoCorrect='off'
                    autoCapitalize='none'
                    spellCheck={false}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? 'login-totp-error' : undefined}
                    placeholder='XXXXX-XXXXX'
                    autoFocus
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                ) : (
                  <InputOTP
                    id='login-totp'
                    maxLength={6}
                    allowAutofill
                    autoComplete='one-time-code'
                    inputMode='numeric'
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? 'login-totp-error' : undefined}
                    autoFocus
                    value={code}
                    onChange={setCode}
                    onComplete={(value) => void submitCode(value)}
                  >
                    <InputOTPGroup>
                      {OTP_SLOTS.map((index) => (
                        <InputOTPSlot key={index} index={index} />
                      ))}
                    </InputOTPGroup>
                  </InputOTP>
                )}
              </div>
              {error ? (
                <p
                  id='login-totp-error'
                  className='text-sm text-destructive'
                  role='alert'
                >
                  {error}
                </p>
              ) : null}
              <Button
                className='mt-2 h-10 w-full rounded-lg font-medium'
                type='submit'
                loading={pending}
                disabled={
                  pending || !code.trim() || (!recoveryMode && code.length < 6)
                }
              >
                <ShieldCheck aria-hidden className='size-4' />
                {pending ? '验证中…' : '验证并登录'}
              </Button>
              <div className='flex items-center justify-between text-sm'>
                <button
                  type='button'
                  className='underline underline-offset-4'
                  disabled={pending}
                  onClick={() => {
                    setRecoveryMode((v) => !v)
                    setCode('')
                    setError('')
                  }}
                >
                  {recoveryMode ? '使用验证器验证码' : '使用恢复码'}
                </button>
                <button
                  type='button'
                  className='text-muted-foreground underline underline-offset-4'
                  disabled={pending}
                  onClick={backToPassword}
                >
                  返回
                </button>
              </div>
            </form>
          ) : (
            <form className='mt-8 space-y-4' onSubmit={onSubmit}>
              <div className='space-y-2'>
                <Label htmlFor='login-username'>用户名</Label>
                <Input
                  id='login-username'
                  className='h-10 rounded-lg'
                  allowAutofill
                  required
                  autoComplete='username'
                  autoCorrect='off'
                  autoCapitalize='none'
                  spellCheck={false}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? 'login-form-error' : undefined}
                  placeholder='输入面板用户名'
                  autoFocus
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value)
                    if (username.trim() !== e.target.value.trim())
                      setVerification({ ready: false, token: '' })
                  }}
                />
              </div>
              <div className='space-y-2'>
                <Label htmlFor='login-password'>密码</Label>
                <div className='relative'>
                  <Input
                    id='login-password'
                    type={showPassword ? 'text' : 'password'}
                    className='h-10 rounded-lg pe-10'
                    allowAutofill
                    required
                    autoComplete='current-password'
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? 'login-form-error' : undefined}
                    placeholder='输入密码'
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button
                    type='button'
                    aria-label={showPassword ? '隐藏密码' : '显示密码'}
                    aria-pressed={showPassword}
                    title={showPassword ? '隐藏密码' : '显示密码'}
                    onClick={() => setShowPassword((v) => !v)}
                    className='group absolute inset-y-0 end-0 flex w-10 items-center justify-center rounded-e-lg text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:after:pointer-events-none pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2 pointer-coarse:after:content-[""]'
                  >
                    {showPassword ? (
                      <EyeOff aria-hidden className='size-4' />
                    ) : (
                      <Eye aria-hidden className='size-4' />
                    )}
                    <span
                      role='tooltip'
                      aria-hidden='true'
                      className='pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 rounded-md border bg-popover px-2 py-0.5 text-[11px] whitespace-nowrap text-popover-foreground opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100'
                    >
                      {showPassword ? '隐藏密码' : '显示密码'}
                    </span>
                  </button>
                </div>
              </div>
              <LoginVerification
                key={attempt}
                username={username.trim()}
                onChange={(ready, token) => setVerification({ ready, token })}
              />
              {error ? (
                <p
                  id='login-form-error'
                  className='text-sm text-destructive'
                  role='alert'
                >
                  {error}
                </p>
              ) : null}
              <Button
                className='mt-2 h-10 w-full rounded-lg font-medium'
                type='submit'
                loading={pending}
                disabled={
                  pending || !verification.ready || !username.trim() || !password
                }
              >
                <LogIn aria-hidden className='size-4' />
                {pending ? '登录中…' : '登录'}
              </Button>
            </form>
          )}
        </div>
      </main>
    </div>
  )
}
