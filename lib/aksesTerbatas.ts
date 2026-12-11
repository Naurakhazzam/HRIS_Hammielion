/**
 * Aplikasi lama ini sudah tidak dipakai lagi (Desember 2026) — semua karyawan pindah ke
 * https://hris.hammielion.com. Yang masih boleh masuk hanya dua orang di bawah ini.
 *
 * Pencocokan dilakukan dua cara supaya tidak meleset:
 *  1. bagian depan email login (mis. fauzan.rahman@...), atau
 *  2. nama lengkap karyawan yang tertaut ke akun (employees.full_name).
 * Huruf besar/kecil, spasi, titik, dan gelar di belakang nama diabaikan.
 */

export const ALAMAT_BARU = 'https://hris.hammielion.com'

const NAMA_DIIZINKAN = ['fauzanrahman', 'irmayanti']

function rapikan(teks: string): string {
  return teks.toLowerCase().replace(/[^a-z]/g, '')
}

export function namaDiizinkan(teks: string | null | undefined): boolean {
  if (!teks) return false
  const bersih = rapikan(teks)
  return NAMA_DIIZINKAN.some((n) => bersih.startsWith(n))
}

export function emailDiizinkan(email: string | null | undefined): boolean {
  if (!email) return false
  return namaDiizinkan(email.split('@')[0])
}
