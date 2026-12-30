"""keep free of web stuff to be able to test with mockup data"""

from abc import ABC
from meteodatalab import data_source, grib_decoder
import numpy as np


class WindFilter(ABC):
    def __init__(self, data_source, center, radius, max_kmh, min_kmh, wind_dir, wind_dev):

        # check input
        if wind_dir > 360:
            raise ValueError("direction cannot surpass 360°")
        if wind_dir < 0:
            raise ValueError("direction cannot be lower than 0°")
        if wind_dev > 180:
            raise ValueError("wind deviation cannot surpass 180°")
        if wind_dev < 0:
            raise ValueError("wind deviation cannot be smaller than 0°, this would be too accurate. think again.")

        # pull data from grib
        grib_dataset = grib_decoder.load(data_source, {"param": ["SP_10M", "DD_10M"]})
        self.speed_kmh = grib_dataset["SP_10M"].squeeze() * 3.6  # von m/s zu km/h
        self.direction = (grib_dataset["DD_10M"].squeeze().values + 180) % 360

        self._data_source = data_source
        self._center = center
        self._radius = radius
        self._max_kmh = max_kmh 
        self._min_kmh = min_kmh 
        self._wind_dir = wind_dir
        self._wind_dev = wind_dev
        self._EARTH_RADIUS = 6371000  # median distance from center of earth to geoid

        _area_mask(self)
        _speed_mask(self)
        _direction_mask(self)

    def _area_mask(self):
        # Hafersine algo für distanzen aus lon und lat
        self.lat = np.radians(self.speed_kmh.lat.values)
        self.lon = np.radians(self.speed_kmh.lon.values)
        self.lat0, self.lon0 = np.radians(self._center)

        # Hafersine algo from lat/lon to distence
        a = np.sin((self.lat - self.lat0) / 2) ** 2 + np.cos(self.lat0) * np.cos(self.lat) * np.sin((self.lon - self.lon0) / 2) ** 2
        self.distance = 2 * self._EARTH_RADIUS * np.arcsin(np.sqrt(a))

        self.area_mask = distance <= radius

    def _speed_mask(self):  # min/max
        self.speed_mask = (self.speed_kmh.values >= self._min_kmh) & (self.speed_kmh.values <= self._max_kmh)

    def _direction_mask(self):
        upper_direction_bound = (self._wind_dir + self._wind_dev) % 360
        lower_direction_bound = (self._wind_dir - self._wind_dev) % 360

        if lower_direction_bound <= upper_direction_bound:
            self.dir_mask = (self.direction >= lower_direction_bound) & (self.direction <= upper_direction_bound)
        else:
            self.dir_mask = (self.direction >= lower_direction_bound) | (self.direction <= upper_direction_bound)

    def apply(self):
        return None
