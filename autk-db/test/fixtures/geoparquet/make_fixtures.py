"""Writes the GeoParquet fixtures used by load-geoparquet.test.ts.

Run with a Python that has geopandas (>= 1.0) and pyarrow:  python make_fixtures.py
The points are three street-level camera positions in Lower Manhattan.
"""
import json

import geopandas as gpd
import pandas as pd
import pyarrow.parquet as pq
from shapely import to_wkb
from shapely.geometry import LineString, Point

LONLAT = [(-73.9945, 40.7286), (-73.9934, 40.7280), (-74.0006, 40.7289)]


def frames(crs="EPSG:4326"):
    gdf = gpd.GeoDataFrame(
        {
            "frame_id": ["a:1", "a:2", "a:3"],
            "heading_deg": [10.0, 95.5, None],
            "captured_at": pd.to_datetime(["2016-06-28T14:00:46Z", "2016-06-28T14:00:48Z", None]),
            "camera_slot": [3, 4, 3],
        },
        geometry=[Point(xy) for xy in LONLAT],
        crs="EPSG:4326",
    )
    return gdf.to_crs(crs)


def write(gdf, name, **kwargs):
    gdf.to_parquet(name, index=False, **kwargs)
    # Drop the pandas metadata: it is large and not needed.
    table = pq.read_table(name)
    meta = {k: v for k, v in table.schema.metadata.items() if k != b"pandas"}
    pq.write_table(table.replace_schema_metadata(meta), name)


def edit_geo(name, out, edit):
    table = pq.read_table(name)
    meta = table.schema.metadata
    table, geo = edit(table, json.loads(meta[b"geo"]))
    pq.write_table(table.replace_schema_metadata({**meta, b"geo": json.dumps(geo).encode()}), out)


write(frames("EPSG:2263"), "points_2263.parquet")
write(frames(), "points_4326.parquet")
write(frames(), "points_bbox.parquet", write_covering_bbox=True)


def omit_crs(table, geo):
    del geo["columns"]["geometry"]["crs"]
    return table, geo


def null_crs(table, geo):
    geo["columns"]["geometry"]["crs"] = None
    return table, geo


def rename_to_loc(table, geo):
    geo["primary_column"] = "loc"
    geo["columns"] = {"loc": geo["columns"]["geometry"]}
    return table.rename_columns(["loc" if n == "geometry" else n for n in table.column_names]), geo


edit_geo("points_4326.parquet", "points_nocrs.parquet", omit_crs)
edit_geo("points_4326.parquet", "points_nullcrs.parquet", null_crs)
edit_geo("points_4326.parquet", "points_loc.parquet", rename_to_loc)

write(gpd.GeoDataFrame({"name": ["street"]}, geometry=[LineString(LONLAT)], crs="EPSG:4326"), "line.parquet")
write(gpd.GeoDataFrame({"name": ["p", "l"]}, geometry=[Point(LONLAT[0]), LineString(LONLAT[:2])], crs="EPSG:4326"), "mixed.parquet")

plain = frames().assign(lon=[x for x, _ in LONLAT], lat=[y for _, y in LONLAT])
plain["wkb"] = to_wkb(plain.geometry.values)
pd.DataFrame(plain.drop(columns="geometry")).to_parquet("plain.parquet", index=False)
