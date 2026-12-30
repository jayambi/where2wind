# libaries
import os

os.environ["ECCODES_VERSION_CHECK_OFF"] = "1"  # ogd complains if this is not here

from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np
from matplotlib.colors import LinearSegmentedColormap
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

# Gesuchte Windrichtung 0°/360° = Nord - im Uhrzeigersinn  "dev = deviation"
wind_dir = 350
wind_dev = 20


def filter_data(data_source, center, radius, max_kmh, min_kmh, wind_dir, wind_dev):

    assert wind_dir <= 360
    assert wind_dir >= 0
    assert wind_dev <= 180
    assert wind_dev >= 0

    if isinstance(data_source, dict):
        # Bereits geladene Daten aus WindDataHandler.get_wind_data(): {"speed": DataArray, "direction": DataArray}
        speed_kmh = data_source["speed"].squeeze() * 3.6  # von m/s zu km/h
        direction = (data_source["direction"].squeeze().values + 180) % 360
    else:  # also hier ist der Fall, dass ein DataSource Pfad übergeben bekommen, nicht schon geladene Daten
        # SP_10m speed 10 ab boden, DD_10m direction 10m ab boden
        grib_dataset = grib_decoder.load(data_source, {"param": ["SP_10M", "DD_10M"]})

        # pull data from grib
        speed_kmh = grib_dataset["SP_10M"].squeeze() * 3.6  # von m/s zu km/h
        direction = (grib_dataset["DD_10M"].squeeze().values + 180) % 360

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

    # combine all masks
    mask = area_mask & speed_mask & dir_mask

    # apply mask to data
    return np.column_stack(
        [
            speed_kmh.lon.values[mask],
            speed_kmh.lat.values[mask],
            speed_kmh.values[mask],
            direction[mask],
        ]
    )


def plot_data(data, center, radius):
    lon, lat, speed, direction = data.T
    center_lat, center_lon = center

    # direction = woher der Wind kommt, Pfeile zeigen wohin er weht (daher minus)
    u = np.sin(np.radians(direction))
    v = np.cos(np.radians(direction))

    # Suchradius von Metern in Grad umrechnen (1° Breite = ca. 111 km)
    angle = np.linspace(0, 2 * np.pi, 200)
    radius_lat = np.degrees(radius / 6371000)
    radius_lon = radius_lat / np.cos(np.radians(center_lat))

    fig, ax = plt.subplots(figsize=(9, 8))
    ax.plot(
        center_lon + radius_lon * np.sin(angle),
        center_lat + radius_lat * np.cos(angle),
        color="gray",
        linewidth=1,
        label=f"Suchradius {radius / 1000:.0f} km",
    )

    # alle Pfeile gleich lang, Farbe = Geschwindigkeit
    blues = LinearSegmentedColormap.from_list("wind", ["#86b6ef", "#0d366b"])
    arrows = ax.quiver(
        lon, lat, u, v, speed, cmap=blues, pivot="mid", scale=35, width=0.003
    )
    fig.colorbar(arrows, label="Windgeschwindigkeit [km/h]")

    ax.scatter(
        center_lon,
        center_lat,
        color="#eb6834",
        edgecolor="white",
        s=120,
        zorder=3,
        label="Zentrum (ZÜRI!!)",
    )

    ax.set_aspect(1 / np.cos(np.radians(center_lat)))  # sonst ist die Karte verzerrt
    ax.ticklabel_format(useOffset=False)
    ax.set_xlabel("Längengrad [°]")
    ax.set_ylabel("Breitengrad [°]")
    ax.set_title(f"Wind 10 m über Grund – {len(data)} Treffer")
    ax.legend(loc="upper right")
    plt.show()


if __name__ == "__main__":
    data = filter_data(source, center, radius, max_kmh, min_kmh, wind_dir, wind_dev)
    print(data)
    plot_data(data, center, radius)
