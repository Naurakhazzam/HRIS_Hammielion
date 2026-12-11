/**
 * proxy.ts  (sebelumnya middleware.ts — diubah sesuai konvensi Next.js 16)
 * Proxy Next.js untuk mengelola session Supabase Auth secara otomatis.
 * Berjalan di setiap request sebelum halaman dirender.
 *
 * Fungsi utama:
 * - Refresh access token Supabase yang kedaluwarsa
 * - Redirect ke /login jika user belum terautentikasi (untuk route yang dilindungi)
 * - Redirect ke /dashboard jika user sudah login tapi mengakses /login
 */

import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ALAMAT_BARU, emailDiizinkan, namaDiizinkan } from '@/lib/aksesTerbatas'

// Route yang tidak memerlukan autentikasi
const PUBLIC_ROUTES = ['/pindah', '/login', '/signup', '/forgot-password', '/reset-password', '/auth/callback', '/lamaran', '/api/lamaran', '/api/signup', '/daftar-baru', '/api/invite']
// Bug lama: '/signup' (Daftar Akun Karyawan) TIDAK PERNAH ada di daftar ini sejak fitur itu
// dibuat — karyawan yang belum punya akun (belum login) yang justru target penggunanya selalu
// dilempar balik ke /login sebelum sempat lihat form Daftar. '/api/signup' (endpoint submit-nya)
// juga ikut ditambahkan supaya form-nya benar-benar bisa dipakai selesai-selesai.
// Catatan: '/reset-password' harus tetap publik meski secara teknis user sudah
// "login" lewat sesi recovery dari /auth/callback — kalau dianggap AUTH_ROUTE dan
// di-redirect ke /dashboard, karyawan tidak akan sempat mengisi password baru.
// Catatan: '/lamaran' dan '/api/lamaran' di atas sudah otomatis mencakup
// '/lamaran/status', '/api/lamaran/status', dan '/api/lamaran/screening-answers'
// lewat pengecekan startsWith() di bawah.

// Route yang hanya bisa diakses sebelum login
const AUTH_ROUTES = ['/login', '/signup']

// Desember 2026: aplikasi ini sudah tidak dipakai karyawan (pindah ke hris.hammielion.com).
// Pendaftaran/undangan akun karyawan ditutup total. Lamaran pelamar (/lamaran) tetap jalan
// karena belum ada di sistem baru.
const TUTUP_UNTUK_SEMUA = ['/signup', '/api/signup', '/daftar-baru', '/api/invite']

function arahkanKePengumuman(request: NextRequest) {
  const url = request.nextUrl.clone()
  url.pathname = '/pindah'
  url.search = ''
  return NextResponse.redirect(url)
}

// Hanya Fauzan Rahman dan Irma Yanti yang masih boleh masuk (lihat lib/aksesTerbatas.ts).
// Dicek lewat email dulu (tanpa query); kalau tidak cocok, lewat nama karyawan yang tertaut.
async function bolehMasuk(
  supabase: SupabaseClient,
  userId: string,
  email: string | undefined
): Promise<boolean> {
  if (emailDiizinkan(email)) return true
  const { data } = await supabase
    .from('users')
    .select('employees(full_name)')
    .eq('id', userId)
    .maybeSingle()
  const emp = (data as { employees?: { full_name?: string } | { full_name?: string }[] } | null)?.employees
  const nama = Array.isArray(emp) ? emp[0]?.full_name : emp?.full_name
  return namaDiizinkan(nama)
}

export async function proxy(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request,
  })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          )
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // Refresh session — JANGAN hapus baris ini
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { pathname } = request.nextUrl

  // Jika user belum login dan mengakses route yang dilindungi → redirect ke /login
  // Bug lama: tujuan asal (mis. link Absen QR) tidak pernah dibawa ke /login, dan setelah
  // login selalu dilempar ke /dashboard begitu saja — karyawan yang scan QR tapi belum login
  // di device itu (device bersama, atau sesi HP sendiri sudah habis; sering terjadi pas
  // perbantuan di cabang lain karena bukan device yang biasa dipakai) jadi harus scan ulang dari
  // nol tanpa tahu itu perlu, sering disangka "QR-nya tidak bisa dipakai". Sekarang tujuan asal
  // dibawa lewat ?next=, dan halaman login mengarahkan balik ke situ setelah berhasil.
  if (!user && !PUBLIC_ROUTES.some((route) => pathname.startsWith(route))) {
    const loginUrl = request.nextUrl.clone()
    loginUrl.pathname = '/login'
    loginUrl.search = ''
    loginUrl.searchParams.set('next', pathname + request.nextUrl.search)
    return NextResponse.redirect(loginUrl)
  }

  // Halaman pengumuman selalu boleh dibuka siapa saja.
  if (pathname.startsWith('/pindah')) return supabaseResponse

  // Aplikasi lama sudah ditutup untuk karyawan (pindah ke hris.hammielion.com):
  // pendaftaran akun / undangan karyawan baru di aplikasi ini ikut ditutup.
  if (TUTUP_UNTUK_SEMUA.some((route) => pathname.startsWith(route))) {
    return arahkanKePengumuman(request)
  }

  // Yang sudah login tapi bukan Fauzan Rahman / Irma Yanti → keluarkan & tampilkan pengumuman.
  if (user && !(await bolehMasuk(supabase, user.id, user.email))) {
    await supabase.auth.signOut()
    const res = pathname.startsWith('/api/')
      ? NextResponse.json({ error: `Aplikasi ini sudah tidak dipakai. Gunakan ${ALAMAT_BARU}` }, { status: 403 })
      : arahkanKePengumuman(request)
    // Bawa cookie hasil signOut supaya sesi lama benar-benar terhapus di browser.
    supabaseResponse.cookies.getAll().forEach((c) => res.cookies.set(c))
    return res
  }

  // Jika user sudah login dan mengakses halaman auth → redirect ke /dashboard
  if (user && AUTH_ROUTES.some((route) => pathname.startsWith(route))) {
    const dashboardUrl = request.nextUrl.clone()
    dashboardUrl.pathname = '/dashboard'
    return NextResponse.redirect(dashboardUrl)
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    /*
     * Jalankan proxy pada semua path KECUALI:
     * - _next/static  (file static Next.js)
     * - _next/image   (optimisasi gambar Next.js)
     * - favicon.ico   (icon browser)
     * - file dengan ekstensi (gambar, font, dll)
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
