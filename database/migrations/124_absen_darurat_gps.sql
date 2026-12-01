-- 124: Absen Darurat GPS.
--
-- Masalah: titik koordinat toko bisa meleset dari posisi toko sebenarnya, dan GPS HP di dalam
-- bangunan sering meleset ±20-40 m. Akibatnya karyawan yang benar-benar di dalam toko bisa
-- ditolak "di luar radius" (kasus 12-11-2026, Toko Pusat). Absen jadi gagal total.
--
-- Solusi (AbsenSekarang.tsx): gagal radius pertama -> tombol Refresh halaman. Masih gagal setelah
-- refresh -> muncul pilihan "Absen Darurat". Absen darurat TETAP wajib GPS (koordinat & jarak
-- aslinya disimpan) + foto, tapi tidak ditolak karena radius, dan ditandai di rekap absensi supaya
-- HR cek fotonya.
--
-- Kolom penanda per aksi (masuk & pulang independen). Trigger enforce_checkin_radius:
--   - flag darurat = true  -> jarak di luar radius DIIZINKAN (jarak tetap dicatat).
--   - flag darurat = true tapi ternyata di dalam radius -> flag dimatikan (bukan darurat).
--   - Karyawan sendiri tidak bisa mengubah/menghapus flag di luar aksi absen yang bersangkutan
--     (supaya tanda "cek foto" tidak bisa dihilangkan diam-diam). HR/admin tetap bebas edit.

alter table public.attendances
  add column if not exists check_in_gps_emergency  boolean not null default false,
  add column if not exists check_out_gps_emergency boolean not null default false;

create or replace function public.enforce_checkin_radius()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
declare
  v_branch_id uuid;
  v_name      text;
  v_lat       numeric;
  v_lng       numeric;
  v_radius    int;
  v_dist      numeric;
  v_is_out    boolean;
  v_p_lat     numeric;
  v_p_lng     numeric;
  v_emergency boolean;
begin
  if auth.uid() is null
     or NEW.source is distinct from 'qr' and NEW.source is distinct from 'mobile'
     or NEW.employee_id is distinct from get_my_employee_id() then
    return NEW;
  end if;

  if TG_OP = 'INSERT' and NEW.check_in is not null then
    v_is_out := false;
    NEW.check_out_gps_emergency := false;
  elsif TG_OP = 'UPDATE' and NEW.check_out is not null and NEW.check_out is distinct from OLD.check_out then
    v_is_out := true;
    NEW.check_in_gps_emergency := OLD.check_in_gps_emergency;
  else
    if TG_OP = 'UPDATE' then
      NEW.check_in_gps_emergency  := OLD.check_in_gps_emergency;
      NEW.check_out_gps_emergency := OLD.check_out_gps_emergency;
    end if;
    return NEW;
  end if;

  v_branch_id := case when v_is_out then NEW.check_out_branch_id else NEW.check_in_branch_id end;
  if v_branch_id is null then
    select branch_id into v_branch_id from employees where id = NEW.employee_id;
  end if;

  select name, latitude, longitude, coalesce(checkin_radius_meters, 150)
  into v_name, v_lat, v_lng, v_radius
  from branches where id = v_branch_id;

  if v_lat is null or v_lng is null then
    if v_is_out then NEW.check_out_gps_emergency := false; else NEW.check_in_gps_emergency := false; end if;
    return NEW;
  end if;

  v_p_lat := case when v_is_out then NEW.check_out_lat else NEW.check_in_lat end;
  v_p_lng := case when v_is_out then NEW.check_out_lng else NEW.check_in_lng end;
  if v_p_lat is null or v_p_lng is null then
    raise exception 'Lokasi GPS wajib untuk absen di %. Aktifkan lokasi HP, muat ulang halaman, lalu coba lagi.', v_name
      using errcode = 'P0001';
  end if;

  v_emergency := case when v_is_out then NEW.check_out_gps_emergency else NEW.check_in_gps_emergency end;
  v_dist := distance_meters(v_p_lat, v_p_lng, v_lat, v_lng);
  if v_dist > v_radius + 5 then
    if not coalesce(v_emergency, false) then
      raise exception 'Anda berada %m dari % — maksimal %m untuk bisa absen.', round(v_dist), v_name, v_radius
        using errcode = 'P0001';
    end if;
  else
    v_emergency := false;
  end if;

  if v_is_out then
    NEW.check_out_distance_m    := round(v_dist);
    NEW.check_out_gps_emergency := coalesce(v_emergency, false);
  else
    NEW.check_in_distance_m     := round(v_dist);
    NEW.check_in_gps_emergency  := coalesce(v_emergency, false);
  end if;

  return NEW;
end;
$function$;
