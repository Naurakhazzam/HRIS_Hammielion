// Toleransi keterlambatan — kebijakan tidak diumumkan ke karyawan, berlaku untuk semua orang dan
// semua sumber absen (QR, fingerprint, manual). Keterlambatan ASLI tetap disimpan & ditampilkan
// apa adanya (notifikasi, Rekap Absensi, Ranking) — toleransi ini HANYA mengecilkan potongan gaji,
// bukan menyembunyikan datanya.
export const LATE_TOLERANCE_MINUTES = 10

/** Menit keterlambatan yang benar-benar dipotong dari gaji, setelah toleransi. */
export function chargeableLateMinutes(lateMinutes: number, source?: string | null): number {
  if (lateMinutes <= LATE_TOLERANCE_MINUTES) return 0
  return lateMinutes
}

/** True kalau keterlambatan hari itu masuk toleransi (telat tapi tidak dipotong). */
export function isLateTolerated(lateMinutes: number, source?: string | null): boolean {
  return lateMinutes > 0 && lateMinutes <= LATE_TOLERANCE_MINUTES
}
