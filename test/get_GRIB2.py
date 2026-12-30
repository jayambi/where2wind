import os
from pathlib import Path

import matplotlib.pyplot as plt
from earthkit.data import config
from meteodatalab import grib_decoder, ogd_api
from meteodatalab.operators import wind

os.environ["ECCODES_VERSION_CHECK_OFF"] = "1"
config.set("cache-policy", "temporary")

GRIB_FILE = Path(__file__).parent / "wind_speed.grib2"

req_u = ogd_api.Request(
    collection="ogd-forecasting-icon-ch1",
    variable="U_10M",
    ref_time="latest",
    perturbed=False,
    lead_time="P0DT0H",
)
req_v = ogd_api.Request(
    collection="ogd-forecasting-icon-ch1",
    variable="V_10M",
    ref_time="latest",
    perturbed=False,
    lead_time="P0DT0H",
)

u = ogd_api.get_from_ogd(req_u)
v = ogd_api.get_from_ogd(req_v)
print(wind.speed(u, v))

speed = wind.speed(u, v)

# Erste 10 Gitterzellen
print(speed.isel(cell=slice(0, 10)))

# Eine einzelne Gitterzelle
print(speed.isel(cell=1000))

# Koordinaten
print(speed.lat.values)
print(speed.lon.values)

# Reine NumPy-Daten
print(speed.values)

# Datenmenge im Arbeitsspeicher
print(speed.nbytes / 1024**2, "MiB")

# Windgeschwindigkeit [m/s] und Windrichtung [Grad] als GRIB2-Datei speichern
with open(GRIB_FILE, "wb") as f:
    grib_decoder.save(speed, f)
    grib_decoder.save(wind.direction(u, v), f)
print("Gespeichert:", GRIB_FILE)

speed = wind.speed(u, v)

# Erstes Ensemble-Mitglied auswählen
speed = speed.isel(eps=0).squeeze()

plt.figure(figsize=(14, 9))

plt.scatter(
    speed.lon.values,
    speed.lat.values,
    c=speed.values * 3.6,
    cmap="turbo",
    s=1,
    vmin=0,
    vmax=60,
)

plt.colorbar(label="Windgeschwindigkeit [km/h]")
plt.xlabel("Longitude")
plt.ylabel("Latitude")
plt.title("MeteoSchweiz ICON-CH1 – Wind 10 m über Grund")
plt.show()
