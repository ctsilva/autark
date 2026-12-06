# Tippecanoe vector tile fixture

The source GeoJSON defines three fictional features. The multipolygon crosses the `2/1/1` and `2/2/1` boundary and includes a hole and a separate exterior ring. The line also crosses the boundary. The point is in the eastern tile.

Generate the fixture from the Autark checkout with Tippecanoe 2.79.0. [Official release](https://github.com/felt/tippecanoe/releases/tag/2.79.0)

```sh
out=$(mktemp -d)
tippecanoe --output-to-directory="$out" --minimum-zoom=2 --maximum-zoom=2 \
  --layer=landmarks --no-tile-compression --no-simplification \
  autk-map/test/fixtures/tippecanoe-landmarks.geojson
cp "$out/2/2/1.pbf" autk-map/test/fixtures/tippecanoe-landmarks-2-2-1.pbf
```

The checked-in `2/2/1` tile has SHA-256 `3070a2e3a24a8a11594ed4a6d6283ea18f428e85fb394ad0686639f7f6c7b2e5`.
