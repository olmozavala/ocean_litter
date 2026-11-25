"""Export one or more trajectory files of a release as binary web data.

This is the exporter used for the December 2025 update of
marinelitter.coaps.fsu.edu. Compared with 4_OceanParcels_to_JSON_and_ZIP_V2.py it

* reads a release directly from its consecutive segments (for example the
  2010-2022 file and the 2023-2025 file) and joins them along ``obs`` without
  writing a merged NetCDF first; the observation shared by two segments is
  kept once,
* can keep one observation every ``--stride`` days, so a 16-year release has
  the size of the previous 5-year one,
* is vectorized (seconds per file instead of minutes),
* writes deflated ZIP files that hold only the ``.bin`` file, and
* writes ``<run>_manifest.json`` with the number of files, time steps, start
  date and days per step of every release; the visualizer reads these values
  from ``src/releases.json`` instead of hard-coded numbers.

Binary layout, unchanged (see ParticlesLayer.js): for every country in the
order of the header file, ``int16`` latitudes*100 as [particle, time] followed
by ``int16`` longitudes*100. The header has one line per country:
``name, continent, particles, time steps``. Positions that are not finite are
written as 200 degrees, the value the visualizer treats as "do not draw".

Example (COAPS):

    python3 4b_Export_Web_Binary_Extended.py \
        --segments /Net/work/ozavala/DATA/WorldLitterOutput/2010-2022/UpToDec2022_YesWinds_YesDiffusion_NoUnbeaching \
                   /Net/work/ozavala/DATA/WorldLitterOutput/output_2025_from_HPC/UpToDec2025_YesWinds_YesDiffusion_NoUnbeaching \
        --countries Particles_by_Country_small.csv \
        --out /Net/work/ozavala/DATA/WorldLitterOutput/web_export_2025 \
        --run UpToDec2025_YesWinds_YesDiffusion_NoUnbeaching \
        --year 2010 --subsample 4 6 --stride 3
"""

from __future__ import annotations

import argparse
import json
import os
import zipfile
from os.path import join
from typing import Dict, List, Sequence, Tuple

import numpy as np
import pandas as pd
from netCDF4 import Dataset, num2date

NO_DRAW_DEGREES = 200  # Sentinel used by the visualizer
MIN_PARTICLES_PER_COUNTRY = 20


def read_countries(csv_file: str) -> List[Tuple[str, str, np.ndarray]]:
    """Return (name, continent, particle indices) for every country in file order."""
    df = pd.read_csv(csv_file, index_col=0)
    countries = []
    for name in df.index:
        idx_txt = str(df.loc[name]["idx_country"]).replace("]", "").replace("[", "")
        idx = np.array([int(x) for x in idx_txt.split(",") if x.strip() != ""], dtype=np.int64)
        countries.append((name, str(df.loc[name]["continent"]), idx))
    return countries


def subsample_particles(idx: np.ndarray, keep_one_every: int) -> np.ndarray:
    """Keep one particle every N, with at least MIN_PARTICLES_PER_COUNTRY when possible.

    Same rule as the original exporter, so country particle counts match the
    files already on the website.
    """
    step = keep_one_every
    while (len(idx) / step) < MIN_PARTICLES_PER_COUNTRY and step > 1:
        step -= 1
    return idx[::step]


def read_release(segment_files: Sequence[str]) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Read lat, lon [traj, obs] and the dates [obs] of a release from its segments.

    Segments must be consecutive in time and hold the same trajectories in the
    same order. When a segment starts on the last date of the previous one, the
    duplicated observation is dropped after checking that positions agree.
    """
    lats, lons, dates = [], [], []
    for file_name in segment_files:
        with Dataset(file_name, "r") as nc:
            time_var = nc.variables["time"]
            seg_dates = np.array(
                [np.datetime64(d.strftime("%Y-%m-%d")) for d in num2date(time_var[0, :], time_var.units)]
            )
            lat = np.ma.filled(nc.variables["lat"][:, :].astype(np.float32), np.nan)
            lon = np.ma.filled(nc.variables["lon"][:, :].astype(np.float32), np.nan)
        if dates:
            prev_last = dates[-1][-1]
            if seg_dates[0] == prev_last:
                diff = np.nanmax(np.abs(lat[:, 0] - lats[-1][:, -1]))
                if not diff < 1e-3:
                    raise ValueError(f"{file_name}: positions differ at the shared date {prev_last} (max {diff})")
                lat, lon, seg_dates = lat[:, 1:], lon[:, 1:], seg_dates[1:]
            elif seg_dates[0] != prev_last + np.timedelta64(1, "D"):
                raise ValueError(f"{file_name}: starts {seg_dates[0]}, previous segment ends {prev_last}")
            if lat.shape[0] != lats[-1].shape[0]:
                raise ValueError(f"{file_name}: {lat.shape[0]} trajectories, expected {lats[-1].shape[0]}")
        lats.append(lat)
        lons.append(lon)
        dates.append(seg_dates)
    all_dates = np.concatenate(dates)
    all_lat, all_lon = np.concatenate(lats, axis=1), np.concatenate(lons, axis=1)
    # Files merged with 7_Merge_Merged_Adding_New_Years.py repeat the date at
    # every yearly seam. Keep the first observation of each date.
    repeated = np.concatenate([[False], np.diff(all_dates).astype(int) == 0])
    if repeated.any():
        print(f"  Dropping {int(repeated.sum())} repeated dates: {all_dates[repeated]}", flush=True)
        all_lat, all_lon, all_dates = all_lat[:, ~repeated], all_lon[:, ~repeated], all_dates[~repeated]
    steps = np.unique(np.diff(all_dates).astype(int))
    if not (len(steps) == 1 and steps[0] == 1):
        raise ValueError(f"Observations are not daily: steps found {steps}")
    return all_lat, all_lon, all_dates


def to_int16(degrees: np.ndarray) -> np.ndarray:
    values = np.where(np.isfinite(degrees), degrees, NO_DRAW_DEGREES)
    return np.round(values * 100).astype(np.int16)


def export_release(
    segment_files: Sequence[str],
    countries: List[Tuple[str, str, np.ndarray]],
    out_folder: str,
    out_name: str,
    subsample: Sequence[int],
    stride: int,
    steps_per_file: int,
) -> Dict:
    """Write the header and ZIP files of one release and return its manifest entry."""
    lat, lon, dates = read_release(segment_files)
    lat, lon, dates = lat[:, ::stride], lon[:, ::stride], dates[::stride]
    tot_steps = lat.shape[1]
    num_files = int(np.ceil(tot_steps / steps_per_file))
    print(f"{out_name}: {lat.shape[0]} particles, {tot_steps} steps "
          f"({dates[0]} to {dates[-1]}, every {stride} d), {num_files} files", flush=True)

    for keep in subsample:
        folder = join(out_folder, str(keep))
        os.makedirs(folder, exist_ok=True)
        selection = [(name, cont, subsample_particles(idx, keep)) for name, cont, idx in countries]
        for i_file in range(num_files):
            t0, t1 = i_file * steps_per_file, min((i_file + 1) * steps_per_file, tot_steps)
            header, chunks = "", []
            for name, continent, idx in selection:
                header += f"{name}, {continent}, {len(idx)}, {t1 - t0}\n"
                chunks.append(to_int16(lat[idx, t0:t1]).tobytes())
                chunks.append(to_int16(lon[idx, t0:t1]).tobytes())
            base = f"{out_name}_{i_file:02d}"
            with open(join(folder, base + ".txt"), "w") as f:
                f.write(header)
            with zipfile.ZipFile(join(folder, base + ".zip"), "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
                z.writestr(base + ".bin", b"".join(chunks))

    return {
        "file": out_name,
        "start_date": str(dates[0]),
        "end_date": str(dates[-1]),
        "days_per_step": stride,
        "time_steps": int(tot_steps),
        "steps_per_file": steps_per_file,
        "num_files": num_files,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--segments", nargs="+", required=True,
                        help="Path prefixes of the consecutive segments; _YYYY_MM.nc is appended to each")
    parser.add_argument("--countries", required=True, help="Particles_by_Country_small.csv")
    parser.add_argument("--out", required=True, help="Output folder; one subfolder per subsampling value")
    parser.add_argument("--run", required=True, help="Output file prefix and manifest name")
    parser.add_argument("--year", type=int, required=True)
    parser.add_argument("--months", type=int, nargs="+", default=list(range(1, 13)))
    parser.add_argument("--subsample", type=int, nargs="+", default=[4, 6],
                        help="Keep one particle every N (the website uses 4 on desktop and 6 on mobile)")
    parser.add_argument("--stride", type=int, default=1, help="Keep one observation every N days")
    parser.add_argument("--steps-per-file", type=int, default=200,
                        help="Must match particles_per_file in ParticlesLayer.js")
    args = parser.parse_args()

    country_list = read_countries(args.countries)
    manifest = {"run": args.run, "subsample": args.subsample, "releases": []}
    for month in args.months:
        files = [f"{prefix}_{args.year}_{month:02d}.nc" for prefix in args.segments]
        entry = export_release(files, country_list, args.out, f"{args.run}_{args.year}_{month:02d}",
                               args.subsample, args.stride, args.steps_per_file)
        entry["id"] = month
        manifest["releases"].append(entry)
        with open(join(args.out, f"{args.run}_manifest.json"), "w") as f:
            json.dump(manifest, f, indent=1)
    print("Done")
