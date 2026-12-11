import type { Metadata } from 'next'
import { ALAMAT_BARU } from '@/lib/aksesTerbatas'

export const metadata: Metadata = {
  title: 'Pengumuman — HRIS Hammielion pindah alamat',
}

// Halaman pengumuman untuk semua karyawan: aplikasi lama sudah tidak dipakai.
// Proxy mengarahkan ke sini semua akun selain Fauzan Rahman dan Irma Yanti.
export default function PindahPage() {
  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-lg bg-white rounded-2xl shadow-sm border border-slate-200 p-8 text-center">
        <div className="inline-flex items-center justify-center w-14 h-14 bg-amber-100 rounded-2xl mb-4 text-3xl">
          📢
        </div>
        <h1 className="text-xl font-bold text-slate-800">PENGUMUMAN</h1>
        <p className="text-slate-500 text-sm mt-1">Untuk seluruh karyawan Hammielion</p>

        <div className="mt-6 text-left text-slate-700 text-sm space-y-3 leading-relaxed">
          <p>
            Aplikasi HRIS ini <strong>sudah tidak dipakai lagi</strong>. Semua sudah pindah ke
            alamat web yang baru:
          </p>
          <a
            href={ALAMAT_BARU}
            className="block text-center bg-blue-600 hover:bg-blue-700 text-white font-semibold text-base py-3 rounded-lg transition"
          >
            hris.hammielion.com
          </a>
          <p>
            <strong>Mulai sekarang semua urusan karyawan</strong>, termasuk absen, jadwal, pengajuan
            libur/cuti, lembur, kasbon, slip gaji, dan laporan lainnya,{' '}
            <strong>hanya dilakukan di web hris.hammielion.com</strong>.
          </p>
          <p>
            Data yang diisi di aplikasi lama ini <strong>tidak akan diproses</strong>.
          </p>
          <p>
            Belum punya akun atau tidak bisa masuk di web yang baru?{' '}
            <strong>Silakan hubungi HR Anda.</strong>
          </p>
        </div>

        <p className="mt-8 text-xs text-slate-400">Terima kasih — Manajemen Hammielion</p>
      </div>
    </div>
  )
}
