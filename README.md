# rmlines

Parse and render reMarkable tablet `.rm` binary files (v3/v5/v6) to PNG.

The only JavaScript implementation that handles the v6 CRDT-based format used by current firmware.

## Install

```
npm install rmlines canvas
```

`canvas` is optional -- only needed for PNG rendering, not parsing.

## Usage

### Parse .rm file to structured data

```js
import { parseRmFile } from 'rmlines';

const { version, layers } = parseRmFile(buffer);
// version: 3 | 5 | 6
// layers: [{ lines: [{ brushType, color, baseSize, points }] }]
```

### Render .rm file to PNG

```js
import { renderRmToPNG } from 'rmlines';

const pngBuffer = renderRmToPNG(rmBuffer, 2); // scale factor
```

### Constants

```js
import { RM_WIDTH, RM_HEIGHT } from 'rmlines';
// RM_WIDTH = 1404, RM_HEIGHT = 1872 (reMarkable display pixels)
```

## Supported Versions

- **v3**: Original format. Fixed-width nested arrays.
- **v5**: Same as v3 with one extra int32 per line.
- **v6**: CRDT-based tagged blocks with LEB128 varints. Current firmware.

## API

### `parseRmFile(buffer) -> { version, layers }`

Parse a `.rm` binary buffer into structured layer/line/point data. Works without `canvas` installed.

### `renderRmToPNG(buffer, scale?) -> Buffer | null`

Synchronous render. Returns a PNG buffer, or `null` on failure. Requires `canvas`.

### `renderRmToPng(buffer) -> Promise<Buffer>`

Async render. Returns a PNG buffer. On failure, returns a PNG with the error message rendered on it. Requires `canvas`.

### `RM_WIDTH`, `RM_HEIGHT`

Display dimensions in pixels (1404 x 1872).

## Data Structure

```
layers = [{
  lines: [{
    brushType: number,
    color: number,
    baseSize: number,
    points: [{
      x: number,
      y: number,
      speed: number,
      tilt: number,
      width: number,
      pressure: number
    }]
  }]
}]
```

## License

MIT
