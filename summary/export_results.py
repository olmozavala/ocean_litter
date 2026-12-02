#!/usr/bin/env python3
"""Write ``summary/data/results.json`` for the WorldLitter summary page.

Three sources feed the page:

1. Two short synthetic simulations run here with the repository's kernels, and
   compared with closed-form answers: uniform-flow advection and constant
   diffusion (``Kh`` = 1 m2/s). These need the ``unmarinelitter`` environment.
2. The audit inventory of the 192 monthly-release files on RCC
   (``scripts/recovery_2025_06_20261119/records/inventory_192_13383361.json``).
3. Statistics of one production release, extracted from the COAPS archive by
   ``summary/extract_release_stats.py`` into ``summary/data_raw/``.

Usage, from the repository root::

    source /home/olmozavala/uv/envs/unmarinelitter/bin/activate
    python summary/export_results.py
"""

from __future__ import annotations

import json
import subprocess
import sys
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parents[1]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from parcels import AdvectionRK4, FieldSet, JITParticle, ParticleSet  # noqa: E402

from mykernels.wl_kernels import BrownianMotion2D, periodicBC  # noqa: E402
from utils.io_hycom import add_Kh  # noqa: E402

SUMMARY = REPO / "summary"
INVENTORY = REPO / "scripts/recovery_2025_06_20261119/records/inventory_192_13383361.json"
RELEASE = SUMMARY / "data_raw/release_2010_01.json"
M_PER_DEG = 1852.0 * 60.0   # Parcels' spherical conversion: metres per degree of latitude
KH = 1.0                    # m2/s, the constant set in models/models.py
DT = timedelta(hours=1)     # production integration step
SIG = 5


def r(value, digits: int = SIG):
    """Round for the page: floats to ``digits`` significant digits."""
    if isinstance(value, (list, tuple, np.ndarray)):
        return [r(v, digits) for v in np.asarray(value).tolist()]
    if value is None or isinstance(value, (bool, str, int)):
        return value
    if not np.isfinite(value):
        return None
    return float(f"{value:.{digits}g}")


# ----------------------------------------------------------- kernel checks ---
def synthetic_fieldset(u: float, v: float) -> FieldSet:
    """Uniform velocity (m/s) on a regional spherical grid, with constant Kh."""
    lon = np.linspace(-110, -70, 81, dtype=np.float32)
    lat = np.linspace(-10, 70, 161, dtype=np.float32)
    shape = (len(lat), len(lon))
    fields = FieldSet.from_data(
        {"U": np.full(shape, u, dtype=np.float32), "V": np.full(shape, v, dtype=np.float32)},
        {"lon": lon, "lat": lat}, mesh="spherical")
    add_Kh(fields, lat, lon, KH)
    fields.add_constant("halo_west", lon[0])
    fields.add_constant("halo_east", lon[-1])
    return fields


def run(fields: FieldSet, lat0: np.ndarray, kernels: list, days: int, tmp: Path) -> tuple:
    """Run the kernels for ``days`` and return daily (lon, lat) arrays (particle, day)."""
    import xarray as xr

    lon0 = np.full_like(lat0, -90.0)
    pset = ParticleSet(fieldset=fields, pclass=JITParticle, lon=lon0, lat=lat0)
    kernel = pset.Kernel(kernels[0])
    for extra in kernels[1:]:
        kernel += pset.Kernel(extra)
    out = pset.ParticleFile(name=str(tmp), outputdt=timedelta(days=1))
    pset.execute(kernel, runtime=timedelta(days=days), dt=DT, output_file=out, verbose_progress=False)
    out.export()
    with xr.open_dataset(tmp) as ds:
        return ds.lon.values.astype(np.float64), ds.lat.values.astype(np.float64)


def kernel_checks(tmp_dir: Path) -> dict:
    days = 10
    seconds = days * 86400.0

    # Advection: uniform flow, production kernel order without diffusion.
    cases = [("Eastward 0.5 m/s", 0.5, 0.0, 0.0), ("Eastward 0.5 m/s", 0.5, 0.0, 30.0),
             ("Eastward 0.5 m/s", 0.5, 0.0, 60.0), ("Northward 0.2 m/s", 0.0, 0.2, 30.0)]
    rows = []
    for i, (label, u, v, lat0) in enumerate(cases):
        lon, lat = run(synthetic_fieldset(u, v), np.array([lat0]), [AdvectionRK4, periodicBC],
                       days, tmp_dir / f"adv{i}.nc")
        if u:
            simulated = (lon[0, -1] - lon[0, 0]) * M_PER_DEG * np.cos(np.radians(lat0)) / 1000.0
            exact = u * seconds / 1000.0
        else:
            simulated = (lat[0, -1] - lat[0, 0]) * M_PER_DEG / 1000.0
            exact = v * seconds / 1000.0
        rows.append([label, lat0, r(exact), r(simulated), r(100 * (simulated - exact) / exact, 3)])
    advection = {"columns": ["Flow", "Latitude (°N)", "Exact displacement (km)",
                             "Simulated (km)", "Difference (%)"], "rows": rows}

    # Diffusion: no flow, 5,000 particles at each latitude.
    n = 5000
    lats = [0.0, 30.0, 60.0]
    lat0 = np.repeat(lats, n)
    lon, lat = run(synthetic_fieldset(0.0, 0.0), lat0, [AdvectionRK4, BrownianMotion2D, periodicBC],
                   days, tmp_dir / "diff.nc")
    t = np.arange(lon.shape[1]) * 86400.0
    expected = np.sqrt(2 * KH * t)                      # standard deviation per axis, metres
    series = [{"name": "Expected, √(2·Kh·t)", "y": r(expected), "dash": "dot", "mode": "lines"}]
    table = []
    for k, lat_c in enumerate(lats):
        sel = slice(k * n, (k + 1) * n)
        east = (lon[sel] - lon[sel, :1]) * M_PER_DEG * np.cos(np.radians(lat[sel]))
        north = (lat[sel] - lat[sel, :1]) * M_PER_DEG
        sd_e, sd_n = east.std(axis=0), north.std(axis=0)
        if lat_c in (0.0, 60.0):
            series.append({"name": f"East–west at {lat_c:.0f}°N", "y": r(sd_e), "mode": "markers"})
        table.append([lat_c, r(expected[-1]), r(sd_e[-1]), r(sd_n[-1]),
                      r(100 * (sd_e[-1] / expected[-1] - 1), 3), r(100 * (sd_n[-1] / expected[-1] - 1), 3)])
    return {
        "advection": advection,
        "diffusion": {"x": r(t / 86400.0), "xlabel": "Time (days)",
                      "ylabel": "Standard deviation of displacement (m)", "series": series},
        "diffusion_table": {"columns": ["Latitude (°N)", "Expected after 10 days (m)", "East–west (m)",
                                        "North–south (m)", "East–west difference (%)",
                                        "North–south difference (%)"], "rows": table},
        "particles_per_latitude": n,
        "sampling_error_percent": r(100 / np.sqrt(2 * n), 2),
    }


# --------------------------------------------------------------- inventory ---
def parse_time(text: str) -> datetime:
    return datetime.fromisoformat(text[:19])


def collection() -> dict:
    inv = json.loads(INVENTORY.read_text())
    files = inv["files"]
    by_year: dict = {}
    mismatched = []
    for f in files:
        year, month = f["file"][-10:-3].split("_")
        start, end = parse_time(f["start"]), parse_time(f["end"])
        expected = (end - start).days + 1
        if expected != f["observations"]:
            mismatched.append(f"{year}_{month}")
        y = by_year.setdefault(year, {"n": 0, "obs": [], "bytes": 0, "particles": set()})
        y["n"] += 1
        y["obs"].append(f["observations"])
        y["bytes"] += f["bytes"]
        y["particles"].add(f["particles"])
    rows = [[year, y["n"], min(y["obs"]), max(y["obs"]), r(y["bytes"] / 1e9, 4)]
            for year, y in sorted(by_year.items())]
    total_bytes = sum(f["bytes"] for f in files)
    return {
        "stats": {"items": [
            {"label": "Monthly releases", "value": len(files), "note": "January 2010 to December 2025"},
            {"label": "Particles per release", "value": f"{files[0]['particles']:,}",
             "note": "identical in all 192 files"},
            {"label": "Daily observations", "value": f"{sum(f['observations'] for f in files):,}",
             "note": "per particle, summed over files"},
            {"label": "Size on RCC", "value": f"{total_bytes / 1e9:.0f} GB", "note": "2023–2025 segments only"},
        ]},
        "by_year": {"columns": ["Release year", "Files", "Fewest observations", "Most observations",
                                "Size (GB)"], "rows": rows},
        "mismatched": mismatched,
        "files": len(files),
        "day_shifted": inv["legacy_start_exceptions"],
        "hour_offset": [x["release"] for x in inv["inherited_time_offsets"]],
        "june": inv["june"],
        "total_gb": r(total_bytes / 1e9, 4),
    }


# ------------------------------------------------------- production release ---
def release() -> dict:
    d = json.loads(RELEASE.read_text())
    rows = d["series"]
    start = parse_time(d["history_period"][0].replace(" ", "T"))
    days = np.array([x["day"] for x in rows], dtype=float)
    years = days / 365.25
    positive = days > 0
    diffusion_rms = np.sqrt(4 * KH * days * 86400.0) / 1000.0       # km, two-dimensional
    get = lambda key: np.array([x.get(key, np.nan) for x in rows], dtype=float)  # noqa: E731

    spread = {
        "x": r(years[positive]), "xlabel": "Years since release (1 January 2010)",
        "ylabel": "Distance from release point (km)", "xlog": True, "ylog": True,
        "series": [
            {"name": "Simulated, root mean square", "y": r(get("rms_km")[positive])},
            {"name": "Simulated, median", "y": r(get("median_km")[positive])},
            {"name": "Diffusion alone, √(4·Kh·t)", "y": r(diffusion_rms[positive]), "dash": "dot"},
        ]}
    retention = {
        "x": r(years[positive]), "xlabel": "Years since release (1 January 2010)",
        "ylabel": "Fraction of particles",
        "series": [
            {"name": f"Moved less than {d['slow_km']:.0f} km in the last day", "y": r(get("slow_fraction")[positive], 4)},
            {"name": "Within 100 km of release point", "y": r(get("within_100km")[positive], 4)},
        ]}
    maps = []
    for snap in d["snapshots"]:
        date = (start + timedelta(days=snap["day"])).strftime("%-d %B %Y")
        maps.append({"title": f"{date} (day {int(snap['day']):,})", "lon": snap["lon"], "lat": snap["lat"],
                     "value": snap["km"], "label": "distance from release", "units": "km",
                     "scale": "sequential", "range": [0, 8000]})
    last = rows[-1]

    def at(day):
        return min(rows, key=lambda x: abs(x["day"] - day))

    table_rows = []
    for label, day in (("30 days", 30), ("1 year", 365), ("5 years", 1826), ("10 years", 3652), ("16 years", last["day"])):
        x = at(day)
        ref = np.sqrt(4 * KH * x["day"] * 86400.0) / 1000.0
        table_rows.append([label, int(x["day"]), r(x["median_km"], 4), r(x["rms_km"], 4), r(ref, 3),
                           r(x["rms_km"] / ref, 3), r(100 * x["slow_fraction"], 3), r(100 * x["within_100km"], 3)])
    b = d["boundary"]
    return {
        "spread": spread, "retention": retention, "maps": {"maps": maps},
        "table": {"columns": ["Elapsed", "Day", "Median distance (km)", "RMS distance (km)",
                              "Diffusion alone, RMS (km)", "Ratio", "Slow particles (%)",
                              "Within 100 km (%)"], "rows": table_rows},
        "boundary": {"columns": ["Check", "Value"], "rows": [
            ["Last observation of the 2010–2022 file", b["history_last"]],
            ["First observation of the 2023–2025 file", b["extension_first"]],
            ["Particles with identical position at the boundary", f"{b['identical_particles']:,} of {d['particles']:,}"],
            ["Largest position jump at the boundary (km)", r(b["max_jump_km"])],
            ["Missing values in the joined record", d["nan_values"]],
            ["Days repeated inside the 2010–2022 file", ", ".join(
                (start + timedelta(days=x["day"])).strftime("%-d %b %Y") for x in d["repeated_days"] if x["file"] == "history")],
            ["Largest position difference between repeated copies (km)",
             r(max(x["max_difference_km"] for x in d["repeated_days"]))],
            ["Observations before and after removing repeats", f"{d['raw_observations']:,} and {d['observations']:,}"],
        ]},
        "final": {"day": int(last["day"]), "median_km": r(last["median_km"], 4), "rms_km": r(last["rms_km"], 4),
                  "p10_km": r(last["p10_km"], 4), "p90_km": r(last["p90_km"], 4),
                  "slow_percent": r(100 * last["slow_fraction"], 3),
                  "within_100km_percent": r(100 * last["within_100km"], 3),
                  "median_daily_km": r(last["median_daily_km"], 3),
                  "median_coast_km": r(last["median_coast_km"], 4),
                  "median_river_km": r(last["median_river_km"], 4)},
        "meta": {k: d[k] for k in ("release", "history", "extension", "history_period", "extension_period",
                                   "parcels_versions", "particles", "observations", "lon_range", "lat_range")},
    }


def main() -> None:
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        checks = kernel_checks(Path(tmp))
    coll = collection()
    rel = release()
    commit = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=REPO, capture_output=True,
                            text=True).stdout.strip()
    release_files = [REPO / "data/release_locations_reduced" / n for n in ("coasts_all_x.csv", "rivers_all_x.csv")]
    n_coast, n_river = (sum(1 for _ in open(p)) for p in release_files)
    inputs = {"items": [
        {"label": "Release points", "value": f"{n_coast + n_river:,}", "note": f"{n_coast:,} coastal, {n_river:,} river"},
        {"label": "Monthly releases", "value": coll["files"], "note": "2010-01 to 2025-12"},
        {"label": "Integration step", "value": "1 hour", "note": "dt in config/MainConfigHPC.py"},
        {"label": "Saved positions", "value": "daily", "note": "output_freq, 24 hours"},
    ]}
    out = {"commit": commit, "checks": checks, "collection": coll, "release": rel, "inputs": inputs}
    (SUMMARY / "data").mkdir(exist_ok=True)
    (SUMMARY / "data/results.json").write_text(json.dumps(out, allow_nan=False))

    print("commit", commit)
    print("advection", checks["advection"]["rows"])
    print("diffusion", checks["diffusion_table"]["rows"], "sampling error %", checks["sampling_error_percent"])
    print("collection", coll["files"], "files,", coll["total_gb"], "GB; date/observation mismatches:", coll["mismatched"])
    print("by year", coll["by_year"]["rows"])
    print("release", rel["final"])
    for row in rel["table"]["rows"]:
        print("  ", row)
    print("boundary", rel["boundary"]["rows"])


if __name__ == "__main__":
    main()
