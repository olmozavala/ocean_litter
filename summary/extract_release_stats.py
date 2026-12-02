"""Summarize one monthly release from the merged trajectory archive at COAPS.

Runs on the COAPS server with its system Python (netCDF4 and NumPy only) and
prints JSON to standard output; it only reads the archive. From this
workstation:

    ssh ozavala@ozavala.coaps.fsu.edu python3 - < summary/extract_release_stats.py \
        > summary/data_raw/release_2010_01.json

The 2010-2022 history and its 2023-2025 extension are separate files. They are
joined here in memory. Observations whose time stamp repeats an earlier one
(the shared day between the two files, and any repeated day inside the history
file) are dropped, and elapsed time is taken from the time variable.
"""
import json
import sys

import netCDF4 as nc
import numpy as np

ROOT = "/Net/work/ozavala/DATA/WorldLitterOutput"
RELEASE = sys.argv[1] if len(sys.argv) > 1 else "2010_01"
HISTORY = f"{ROOT}/2010-2022/UpToDec2022_YesWinds_YesDiffusion_NoUnbeaching_{RELEASE}.nc"
EXTENSION = f"{ROOT}/output_2025_from_HPC/UpToDec2025_YesWinds_YesDiffusion_NoUnbeaching_{RELEASE}.nc"
N_COAST = 28713            # coasts_all_x.csv rows; the remaining particles are river releases
EARTH_RADIUS_KM = 6371.0
SLOW_KM = 2.0              # daily displacement below this is on the scale of diffusion alone


def load(path):
    with nc.Dataset(path) as ds:
        time = ds["time"]
        stamps = nc.num2date(time[0, :], time.units)
        first, last = str(stamps[0]), str(stamps[-1])
        epoch = nc.num2date(0, "days since 2010-01-01 00:00:00")
        days = np.array([(t - epoch).total_seconds() / 86400.0 for t in stamps])
        lat = np.ma.filled(ds["lat"][:], np.nan).astype(np.float32)
        lon = np.ma.filled(ds["lon"][:], np.nan).astype(np.float32)
        version = getattr(ds, "parcels_version", "unknown")
    return lat, lon, first, last, version, days


def distance_km(lat1, lon1, lat2, lon2):
    """Great-circle distance between points given in degrees."""
    p1, p2 = np.radians(lat1.astype(np.float64)), np.radians(lat2.astype(np.float64))
    dlon = np.radians(lon2.astype(np.float64) - lon1.astype(np.float64))
    a = np.sin((p2 - p1) / 2) ** 2 + np.cos(p1) * np.cos(p2) * np.sin(dlon / 2) ** 2
    return 2 * EARTH_RADIUS_KM * np.arcsin(np.sqrt(np.clip(a, 0, 1)))


lat_h, lon_h, h_first, h_last, h_version, days_h = load(HISTORY)
lat_e, lon_e, e_first, e_last, e_version, days_e = load(EXTENSION)

# Restart continuity: the extension should begin exactly where the history ends.
jump = distance_km(lat_h[:, -1], lon_h[:, -1], lat_e[:, 0], lon_e[:, 0])
boundary = {
    "identical_particles": int(np.sum((lat_h[:, -1] == lat_e[:, 0]) & (lon_h[:, -1] == lon_e[:, 0]))),
    "max_jump_km": float(np.nanmax(jump)),
    "history_last": h_last, "extension_first": e_first,
}

lat = np.concatenate([lat_h, lat_e], axis=1)
lon = np.concatenate([lon_h, lon_e], axis=1)
days_all = np.concatenate([days_h, days_e])
n_raw = len(days_all)
# Repeated time stamps: positions must agree before one copy is dropped.
_, keep = np.unique(days_all, return_index=True)
dropped = np.setdiff1d(np.arange(n_raw), keep)
repeats = []
for j in dropped:
    first_copy = int(np.flatnonzero(days_all == days_all[j])[0])
    gap = distance_km(lat[:, first_copy], lon[:, first_copy], lat[:, j], lon[:, j])
    repeats.append({"day": float(days_all[j]), "file": "history" if j < len(days_h) else "extension",
                    "max_difference_km": float(np.nanmax(gap))})
lat, lon, days_all = lat[:, keep], lon[:, keep], days_all[keep]
del lat_h, lon_h, lat_e, lon_e
n_particles, n_obs = lat.shape
last = n_obs - 1
step_days = np.diff(days_all)

sample = np.unique(np.concatenate([np.arange(0, 60, 2), np.arange(60, n_obs, 30), [last]]))
rows = []
for i in sample:
    d = distance_km(lat[:, 0], lon[:, 0], lat[:, i], lon[:, i])
    row = {
        "day": float(days_all[i]),
        "mean_km": float(np.nanmean(d)), "median_km": float(np.nanmedian(d)),
        "p10_km": float(np.nanpercentile(d, 10)), "p90_km": float(np.nanpercentile(d, 90)),
        "rms_km": float(np.sqrt(np.nanmean(d ** 2))),
        "median_coast_km": float(np.nanmedian(d[:N_COAST])),
        "median_river_km": float(np.nanmedian(d[N_COAST:])),
        "within_100km": float(np.mean(d < 100.0)),
    }
    if i > 0:
        step = distance_km(lat[:, i - 1], lon[:, i - 1], lat[:, i], lon[:, i])
        row["slow_fraction"] = float(np.mean(step < SLOW_KM))
        row["median_daily_km"] = float(np.nanmedian(step))
    rows.append(row)

rng = np.random.default_rng(0)
pick = np.sort(rng.choice(n_particles, 4000, replace=False))
snapshots = []
for i in (0, int(np.searchsorted(days_all, 365)), int(np.searchsorted(days_all, 1826)), last):
    d = distance_km(lat[pick, 0], lon[pick, 0], lat[pick, i], lon[pick, i])
    snapshots.append({"day": float(days_all[i]), "lon": lon[pick, i].round(2).tolist(),
                      "lat": lat[pick, i].round(2).tolist(), "km": d.round(0).tolist()})

final = distance_km(lat[:, 0], lon[:, 0], lat[:, last], lon[:, last])
json.dump({
    "release": RELEASE, "history": HISTORY, "extension": EXTENSION,
    "history_period": [h_first, h_last], "extension_period": [e_first, e_last],
    "parcels_versions": [h_version, e_version],
    "particles": int(n_particles), "observations": int(n_obs), "raw_observations": int(n_raw),
    "raw_history_observations": int(len(days_h)), "repeated_days": repeats,
    "time_steps_days": sorted(set(np.round(step_days, 6).tolist())),
    "nan_values": int(np.isnan(lat).sum() + np.isnan(lon).sum()),
    "lon_range": [float(np.nanmin(lon)), float(np.nanmax(lon))],
    "lat_range": [float(np.nanmin(lat)), float(np.nanmax(lat))],
    "boundary": boundary, "slow_km": SLOW_KM, "n_coast": N_COAST,
    "series": rows, "snapshots": snapshots,
    "final_distance_km": np.sort(final[::8]).round(0).tolist(),
}, sys.stdout)
