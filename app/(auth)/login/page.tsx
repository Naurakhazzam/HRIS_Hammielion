'use client'

import { useState, Suspense } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'

function LoginForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  // Kalau datang dari link yang butuh login dulu (mis. Absen QR, lihat middleware.ts), kembali
  // ke situ setelah berhasil login -- bukan selalu /dashboard. Cuma terima path relatif internal
  // (harus diawali "/" tapi bukan "//") supaya tidak bisa dipakai untuk open-redirect ke situs lain.
  function resolveNextPath(): string {
    const next = searchParams.get('next')
    if (next && next.startsWith('/') && !next.startsWith('//')) return next
    return '/dashboard'
  }

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  async function handleLogin(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setLoading(true)
    setError(null)

    const supabase = createClient()

    const { error: authError } = await supabase.auth.signInWithPassword({
      email,
      password,
    })

    if (authError) {
      // Terjemahkan pesan error ke Bahasa Indonesia
      if (authError.message.includes('Invalid login credentials')) {
        setError('Email atau password salah. Silakan coba lagi.')
      } else if (authError.message.includes('Email not confirmed')) {
        setError('Email belum dikonfirmasi. Periksa inbox email Anda.')
      } else if (authError.message.includes('Too many requests')) {
        setError('Terlalu banyak percobaan login. Coba lagi beberapa menit.')
      } else {
        setError('Terjadi kesalahan. Silakan coba lagi.')
      }
      setLoading(false)
      return
    }

    // Tolak login jika akun sudah dinonaktifkan (mis. karyawan resign)
    const { data: { user } } = await supabase.auth.getUser()
    const { data: profile } = await supabase
      .from('users').select('is_active').eq('id', user?.id ?? '').single()

    if (!profile || !profile.is_active) {
      setError('Akun Anda sudah dinonaktifkan. Hubungi HR jika ini tidak sesuai.')
      await supabase.auth.signOut()
      setLoading(false)
      return
    }

    router.push(resolveNextPath())
    router.refresh()
  }

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4">
      <div className="w-full max-w-md">

        {/* Logo & Header */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center w-14 h-14 bg-blue-600 rounded-2xl mb-4 shadow-lg">
            <svg
              className="w-7 h-7 text-white"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"
              />
            </svg>
          </div>
          <h1 className="text-2xl font-bold text-slate-800">Hammielion Management</h1>
          <p className="text-slate-500 text-sm mt-1">Sistem Informasi SDM (HRIS)</p>
        </div>

        {/* Pengumuman pindah alamat — aplikasi lama sudah tidak dipakai karyawan */}
        <div className="bg-amber-50 border border-amber-300 rounded-2xl p-5 mb-6 text-sm text-amber-900">
          <p className="font-bold mb-1">📢 PENGUMUMAN</p>
          <p>
            Aplikasi ini sudah tidak dipakai lagi. Semua absen dan urusan karyawan lainnya sekarang
            di{' '}
            <a href="https://hris.hammielion.com" className="font-bold text-blue-700 underline">
              hris.hammielion.com
            </a>
            . Belum bisa masuk? Hubungi HR Anda.
          </p>
        </div>

        {/* Card Login */}
        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-8">
          <h2 className="text-lg font-semibold text-slate-700 mb-6">Masuk ke Akun Anda</h2>

          <form onSubmit={handleLogin} className="space-y-5">

            {/* Input Email */}
            <div>
              <label
                htmlFor="email"
                className="block text-sm font-medium text-slate-700 mb-1.5"
              >
                Email
              </label>
              <input
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="nama@hammielion.com"
                required
                autoComplete="email"
                disabled={loading}
                className="w-full px-4 py-2.5 rounded-lg border border-slate-300 text-slate-800 placeholder-slate-400 text-sm
                           focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent
                           disabled:bg-slate-50 disabled:cursor-not-allowed transition"
              />
            </div>

            {/* Input Password */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label
                  htmlFor="password"
                  className="block text-sm font-medium text-slate-700"
                >
                  Password
                </label>
                <Link href="/forgot-password" className="text-xs text-blue-600 hover:underline font-medium">
                  Lupa password?
                </Link>
              </div>
              <input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Masukkan password"
                required
                autoComplete="current-password"
                disabled={loading}
                className="w-full px-4 py-2.5 rounded-lg border border-slate-300 text-slate-800 placeholder-slate-400 text-sm
                           focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent
                           disabled:bg-slate-50 disabled:cursor-not-allowed transition"
              />
            </div>

            {/* Pesan Error */}
            {error && (
              <div className="flex items-start gap-2.5 bg-red-50 border border-red-200 rounded-lg px-4 py-3">
                <svg
                  className="w-4 h-4 text-red-500 mt-0.5 flex-shrink-0"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                >
                  <path
                    fillRule="evenodd"
                    d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z"
                    clipRule="evenodd"
                  />
                </svg>
                <p className="text-sm text-red-700">{error}</p>
              </div>
            )}

            {/* Tombol Login */}
            <button
              id="btn-login"
              type="submit"
              disabled={loading}
              className="w-full bg-blue-600 hover:bg-blue-700 active:bg-blue-800
                         text-white font-semibold text-sm py-2.5 rounded-lg
                         transition disabled:opacity-60 disabled:cursor-not-allowed
                         flex items-center justify-center gap-2"
            >
              {loading ? (
                <>
                  <svg
                    className="animate-spin w-4 h-4 text-white"
                    xmlns="http://www.w3.org/2000/svg"
                    fill="none"
                    viewBox="0 0 24 24"
                  >
                    <circle
                      className="opacity-25"
                      cx="12" cy="12" r="10"
                      stroke="currentColor" strokeWidth="4"
                    />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                    />
                  </svg>
                  Memproses...
                </>
              ) : (
                'Masuk'
              )}
            </button>
          </form>
        </div>

        <p className="text-center text-sm text-slate-500 mt-6">
          Belum punya akun? <Link href="/signup" className="text-blue-600 hover:underline font-medium">Daftar di sini</Link>
        </p>

        {/* Footer */}
        <p className="text-center text-xs text-slate-400 mt-6">
          Hammielion Management &copy; {new Date().getFullYear()} &mdash; HRIS v1.0
        </p>
      </div>
    </div>
  )
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-slate-50" />}>
      <LoginForm />
    </Suspense>
  )
}
