# libaries
import os

os.environ["ECCODES_VERSION_CHECK_OFF"] = "1"  # ogd complains if this is not here

from pathlib import Path

import numpy as np
from meteodatalab import data_source, grib_decoder

# link to gribfile
GRIB_FILE = Path(__file__).parent / "wind_speed.grib2"
source = data_source.FileDataSource(datafiles=[str(GRIB_FILE)])

# Gesuchte Windgeschwindigkeit km/h
min_kmh = 0
max_kmh = 30

# gesuchter Ort (ZÜRI!!!)
center_lat = 47.36667
center_lon = 8.55
center = np.array([center_lat, center_lon])

# search radius in meters
radius = 10000

# Gesuchte Windrichtung 0°/360° = Nord - im Uhrzeigersinn
wind_dir = 350
wind_dev = 50


def filter_data(data_source, center, radius, max_kmh, min_kmh, wind_dir, wind_dev):

    assert wind_dir <= 360
    assert wind_dir >= 0
    assert wind_dev <= 180
    assert wind_dev >= 0

    grib_dataset = grib_decoder.load(
        data_source, {"param": ["SP_10M", "DD_10M"]}
    )  # SP_10m speed 10 ab boden, DD_10m direction 10m ab boden

    # pull data from grib
    speed_kmh = grib_dataset["SP_10M"].squeeze() * 3.6  # von m/s zu km/h
    direction = (
        grib_dataset["DD_10M"].squeeze().values % 360
    )  # claude: sonst git 360° nicht 0°

    # Hafersine algo für distanzen aus lon und lat
    lat = np.radians(speed_kmh.lat.values)
    lon = np.radians(speed_kmh.lon.values)
    lat0, lon0 = np.radians(center)
    a = (
        np.sin((lat - lat0) / 2) ** 2
        + np.cos(lat0) * np.cos(lat) * np.sin((lon - lon0) / 2) ** 2
    )
    EARTH_RADIUS = 6371000
    distance = 2 * EARTH_RADIUS * np.arcsin(np.sqrt(a))

    # area and speed mask
    area_mask = distance <= radius
    speed_mask = (speed_kmh.values >= min_kmh) & (speed_kmh.values <= max_kmh)

    # direction mask:
    upper_direction_bound = (wind_dir + wind_dev) % 360
    lower_direction_bound = (wind_dir - wind_dev) % 360
    if lower_direction_bound <= upper_direction_bound:
        dir_mask = (direction >= lower_direction_bound) & (
            direction <= upper_direction_bound
        )
    else:
        dir_mask = (direction >= lower_direction_bound) | (
            direction <= upper_direction_bound
        )

    mask = area_mask & speed_mask & dir_mask

    return np.column_stack(
        [
            speed_kmh.lon.values[mask],
            speed_kmh.lat.values[mask],
            speed_kmh.values[mask],
            direction[mask],
        ]
    )


data = filter_data(source, center, radius, max_kmh, min_kmh, wind_dir, wind_dev)

print(data)
