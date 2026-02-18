/**
 * rmlines - Parse and render reMarkable .rm binary files (v3/v5/v6) to PNG.
 *
 * The only JavaScript implementation that handles the v6 CRDT-based format
 * used by current reMarkable firmware.
 *
 * Exports:
 *   parseRmFile(buffer) -> { version, layers }
 *   renderRmToPng(buffer) -> PNG Buffer (async, returns error PNG on failure)
 *   renderRmToPNG(buffer, scale) -> PNG Buffer (sync)
 *   RM_WIDTH, RM_HEIGHT
 *
 * The "canvas" peer dependency is optional. Parsing works without it;
 * rendering functions will throw if canvas is not installed.
 *
 * @module rmlines
 * @license MIT
 */

let createCanvas;
try {
  createCanvas = (await import('canvas')).createCanvas;
} catch {
  // canvas not installed -- parsing still works, rendering will throw
}

// reMarkable display dimensions (pixels)
export const RM_WIDTH = 1404;
export const RM_HEIGHT = 1872;

// ---------- color map ----------

const COLOR_MAP = {
  0: '#000000', // black
  1: '#808080', // grey
  2: '#FFFFFF', // white
  3: '#FFFF00', // yellow
  4: '#00FF00', // green
  5: '#0000FF', // blue (v3/v5)
  6: '#FF0000', // red (v3/v5)
  7: '#FF0000', // red (v6 PenColor.RED = 7)
  8: '#808080', // grey overlap
  9: '#FFFF00', // highlight
  10: '#00FF00', // green 2
  11: '#00FFFF', // cyan
  12: '#FF00FF', // magenta
  13: '#FFFF00', // yellow 2
};

// ---------- brush types ----------
// Keys cover both v1 and v2 tool IDs that the tablet writes.

const BRUSH_META = {
  0:  { name: 'Ballpoint v1',     alpha: 1.0, widthScale: 1.0,  skip: false },
  1:  { name: 'Marker v1',        alpha: 0.7, widthScale: 1.4,  skip: false },
  2:  { name: 'Fineliner v1',     alpha: 1.0, widthScale: 0.6,  skip: false },
  3:  { name: 'Sharp pencil v1',  alpha: 1.0, widthScale: 0.6,  skip: false },
  4:  { name: 'Tilt pencil v1',   alpha: 0.8, widthScale: 1.0,  skip: false },
  5:  { name: 'Highlighter v1',   alpha: 0.3, widthScale: 4.0,  skip: false },
  6:  { name: 'Eraser',           alpha: 1.0, widthScale: 1.0,  skip: true, eraser: true },
  7:  { name: 'Eraser area',      alpha: 1.0, widthScale: 1.0,  skip: true },
  8:  { name: 'Erase all',        alpha: 1.0, widthScale: 1.0,  skip: true },
  12: { name: 'Ballpoint v2',     alpha: 1.0, widthScale: 1.0,  skip: false },
  13: { name: 'Mechanical pencil', alpha: 1.0, widthScale: 0.5, skip: false },
  14: { name: 'Marker v2',        alpha: 0.7, widthScale: 1.4,  skip: false },
  15: { name: 'Fineliner v2',     alpha: 1.0, widthScale: 0.6,  skip: false },
  16: { name: 'Pencil v2',        alpha: 0.8, widthScale: 1.0,  skip: false },
  17: { name: 'Sharp pencil v2',  alpha: 1.0, widthScale: 0.6,  skip: false },
  18: { name: 'Highlighter v2',   alpha: 0.3, widthScale: 4.0,  skip: false },
  21: { name: 'Calligraphy',      alpha: 1.0, widthScale: 1.2,  skip: false },
  23: { name: 'Shader',           alpha: 0.6, widthScale: 1.0,  skip: false },
};

const DEFAULT_BRUSH = { name: 'Unknown', alpha: 1.0, widthScale: 1.0, skip: false };

function getBrush(type) {
  return BRUSH_META[type] || DEFAULT_BRUSH;
}

// ---------- v6 pen ID -> v3/v5 brush ID mapping ----------
// rmscene Pen enum uses different IDs than v3/v5 brushType.
// We map v6 pen IDs to the brush IDs used in BRUSH_META.
const V6_PEN_TO_BRUSH = {
  0:  0,   // PAINTBRUSH_1 -> Ballpoint v1
  1:  1,   // PENCIL_1 -> Marker v1
  2:  2,   // BALLPOINT_1 -> Fineliner v1
  3:  3,   // MARKER_1 -> Sharp pencil v1
  4:  4,   // FINELINER_1 -> Tilt pencil v1
  5:  5,   // HIGHLIGHTER_1 -> Highlighter v1
  6:  6,   // ERASER
  7:  13,  // MECHANICAL_PENCIL_1
  8:  8,   // ERASER_AREA -> Erase all
  12: 12,  // PAINTBRUSH_2 -> Ballpoint v2
  13: 13,  // MECHANICAL_PENCIL_2
  14: 16,  // PENCIL_2 -> Pencil v2
  15: 15,  // BALLPOINT_2 -> Fineliner v2
  16: 14,  // MARKER_2 -> Marker v2
  17: 17,  // FINELINER_2 -> Sharp pencil v2
  18: 18,  // HIGHLIGHTER_2
  21: 21,  // CALIGRAPHY
  23: 23,  // SHADER
};

// ---------- binary reader ----------

class BinaryReader {
  constructor(buffer) {
    this.buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    this.offset = 0;
  }

  remaining() {
    return this.buf.length - this.offset;
  }

  canRead(n) {
    return this.remaining() >= n;
  }

  skip(n) {
    this.offset += n;
  }

  readBytes(n) {
    const slice = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return slice;
  }

  readString(len) {
    const s = this.buf.toString('utf-8', this.offset, this.offset + len);
    this.offset += len;
    return s;
  }

  readInt32() {
    if (!this.canRead(4)) throw new Error(`EOF reading int32 at offset ${this.offset}`);
    const v = this.buf.readInt32LE(this.offset);
    this.offset += 4;
    return v;
  }

  readUInt32() {
    if (!this.canRead(4)) throw new Error(`EOF reading uint32 at offset ${this.offset}`);
    const v = this.buf.readUInt32LE(this.offset);
    this.offset += 4;
    return v;
  }

  readUInt16() {
    if (!this.canRead(2)) throw new Error(`EOF reading uint16 at offset ${this.offset}`);
    const v = this.buf.readUInt16LE(this.offset);
    this.offset += 2;
    return v;
  }

  readUInt8() {
    if (!this.canRead(1)) throw new Error(`EOF reading uint8 at offset ${this.offset}`);
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readFloat32() {
    if (!this.canRead(4)) throw new Error(`EOF reading float32 at offset ${this.offset}`);
    const v = this.buf.readFloatLE(this.offset);
    this.offset += 4;
    return v;
  }

  readFloat64() {
    if (!this.canRead(8)) throw new Error(`EOF reading float64 at offset ${this.offset}`);
    const v = this.buf.readDoubleLE(this.offset);
    this.offset += 8;
    return v;
  }

  readBool() {
    return this.readUInt8() !== 0;
  }

  /**
   * Read a variable-length unsigned integer (LEB128).
   */
  readVarUInt() {
    let shift = 0;
    let result = 0;
    while (true) {
      if (!this.canRead(1)) throw new Error(`EOF reading varuint at offset ${this.offset}`);
      const byte = this.buf.readUInt8(this.offset);
      this.offset += 1;
      result |= (byte & 0x7F) << shift;
      shift += 7;
      if (!(byte & 0x80)) break;
    }
    return result;
  }

  /**
   * Read a CRDT ID: uint8 part1 + varuint part2.
   */
  readCrdtId() {
    const part1 = this.readUInt8();
    const part2 = this.readVarUInt();
    return { part1, part2 };
  }

  /**
   * Read a tag and return { index, tagType }.
   * Tag is a varuint where lower 4 bits = tag type, upper bits = index.
   */
  readTag() {
    const x = this.readVarUInt();
    const tagType = x & 0xF;
    const index = x >> 4;
    return { index, tagType };
  }

  /**
   * Check if the next bytes are a tag with the given index and type,
   * without advancing the offset.
   */
  checkTag(expectedIndex, expectedType) {
    const saved = this.offset;
    try {
      const { index, tagType } = this.readTag();
      return index === expectedIndex && tagType === expectedType;
    } catch {
      return false;
    } finally {
      this.offset = saved;
    }
  }
}

// ---------- v6 tag type constants (matching rmscene TagType) ----------
const TAG_ID = 0xF;
const TAG_LENGTH4 = 0xC;
const TAG_BYTE8 = 0x8;
const TAG_BYTE4 = 0x4;
const TAG_BYTE1 = 0x1;

// ---------- v6 block type constants ----------
const V6_BLOCK_MIGRATION_INFO = 0x00;
const V6_BLOCK_SCENE_TREE = 0x01;
const V6_BLOCK_TREE_NODE = 0x02;
const V6_BLOCK_SCENE_GLYPH_ITEM = 0x03;
const V6_BLOCK_SCENE_GROUP_ITEM = 0x04;
const V6_BLOCK_SCENE_LINE_ITEM = 0x05;
const V6_BLOCK_SCENE_TEXT_ITEM = 0x06;
const V6_BLOCK_ROOT_TEXT = 0x07;
const V6_BLOCK_SCENE_TOMBSTONE_ITEM = 0x08;
const V6_BLOCK_AUTHOR_IDS = 0x09;
const V6_BLOCK_PAGE_INFO = 0x0A;
const V6_BLOCK_SCENE_INFO = 0x0D;

// ---------- header parsing ----------

const HEADER_PREFIX = 'reMarkable .lines file, version=';

/**
 * Parse the .rm header. Returns { version, reader } with reader positioned
 * right after the header + padding (for v3/v5) or immediately after header (for v6).
 */
function parseHeader(reader) {
  // The header is a fixed-length ASCII string.
  // Known lengths: "reMarkable .lines file, version=X" = 33 chars + padding.
  // Some files pad to 43 bytes total, some have a trailing \n or \0.
  // Strategy: read enough bytes to find the header prefix, extract version,
  // then skip to the end of the 43-byte header region + 10 bytes padding (v3/v5 only).

  if (!reader.canRead(43)) {
    throw new Error('Buffer too small for .rm header');
  }

  const headerRaw = reader.readString(43);
  const prefixIdx = headerRaw.indexOf(HEADER_PREFIX);
  if (prefixIdx === -1) {
    throw new Error(`Not a .rm file: header does not contain "${HEADER_PREFIX}"`);
  }

  // Extract version digit(s) after the prefix
  const afterPrefix = headerRaw.slice(prefixIdx + HEADER_PREFIX.length);
  const versionMatch = afterPrefix.match(/^(\d+)/);
  if (!versionMatch) {
    throw new Error('Could not parse version from header');
  }

  const version = parseInt(versionMatch[1], 10);

  // v6 uses tagged blocks that start immediately after the 43-byte header.
  // v3/v5 have 10 bytes of padding after the header.
  if (version !== 6) {
    if (reader.canRead(10)) {
      reader.skip(10);
    }
  }

  return version;
}

// ---------- v3 parser ----------

function parseV3Layers(reader) {
  const layers = [];
  const numLayers = reader.readInt32();

  if (numLayers < 0 || numLayers > 100) {
    throw new Error(`Suspicious layer count: ${numLayers}`);
  }

  for (let l = 0; l < numLayers; l++) {
    const lines = [];
    const numLines = reader.readInt32();

    if (numLines < 0 || numLines > 500000) {
      throw new Error(`Suspicious line count in layer ${l}: ${numLines}`);
    }

    for (let s = 0; s < numLines; s++) {
      const brushType = reader.readInt32();
      const color = reader.readInt32();
      reader.readInt32(); // unknown/padding
      const baseSize = reader.readFloat32();
      reader.readInt32(); // unknown/padding
      const numPoints = reader.readInt32();

      if (numPoints < 0 || numPoints > 1000000) {
        throw new Error(`Suspicious point count in line ${s}: ${numPoints}`);
      }

      const points = [];
      for (let p = 0; p < numPoints; p++) {
        points.push({
          x: reader.readFloat32(),
          y: reader.readFloat32(),
          speed: reader.readFloat32(),
          tilt: reader.readFloat32(),
          width: reader.readFloat32(),
          pressure: reader.readFloat32(),
        });
      }

      lines.push({ brushType, color, baseSize, points });
    }

    layers.push({ lines });
  }

  return layers;
}

// ---------- v5 parser ----------

function parseV5Layers(reader) {
  const layers = [];
  const numLayers = reader.readInt32();

  if (numLayers < 0 || numLayers > 100) {
    throw new Error(`Suspicious layer count: ${numLayers}`);
  }

  for (let l = 0; l < numLayers; l++) {
    const lines = [];
    const numLines = reader.readInt32();

    if (numLines < 0 || numLines > 500000) {
      throw new Error(`Suspicious line count in layer ${l}: ${numLines}`);
    }

    for (let s = 0; s < numLines; s++) {
      const brushType = reader.readInt32();
      const color = reader.readInt32();
      reader.readInt32(); // unknown
      const baseSize = reader.readFloat32();
      // v5 has an extra unknown int32 compared to v3
      reader.readInt32(); // unknown_line_attribute
      const numPoints = reader.readInt32();

      if (numPoints < 0 || numPoints > 1000000) {
        throw new Error(`Suspicious point count in line ${s}: ${numPoints}`);
      }

      const points = [];
      for (let p = 0; p < numPoints; p++) {
        points.push({
          x: reader.readFloat32(),
          y: reader.readFloat32(),
          speed: reader.readFloat32(),
          tilt: reader.readFloat32(),
          width: reader.readFloat32(),
          pressure: reader.readFloat32(),
        });
      }

      lines.push({ brushType, color, baseSize, points });
    }

    layers.push({ lines });
  }

  return layers;
}

// ---------- v6 scene tree block parser ----------

/**
 * Read a tagged value from the reader, matching by expected index and tag type.
 * Returns the value or throws.
 */
function v6ReadTaggedId(reader, expectedIndex) {
  const { index, tagType } = reader.readTag();
  if (index !== expectedIndex || tagType !== TAG_ID) {
    throw new Error(`Expected tag index=${expectedIndex} type=ID(0xF), got index=${index} type=0x${tagType.toString(16)} at offset ${reader.offset}`);
  }
  return reader.readCrdtId();
}

function v6ReadTaggedBool(reader, expectedIndex) {
  const { index, tagType } = reader.readTag();
  if (index !== expectedIndex || tagType !== TAG_BYTE1) {
    throw new Error(`Expected tag index=${expectedIndex} type=Byte1, got index=${index} type=0x${tagType.toString(16)} at offset ${reader.offset}`);
  }
  return reader.readBool();
}

function v6ReadTaggedUInt32(reader, expectedIndex) {
  const { index, tagType } = reader.readTag();
  if (index !== expectedIndex || tagType !== TAG_BYTE4) {
    throw new Error(`Expected tag index=${expectedIndex} type=Byte4, got index=${index} type=0x${tagType.toString(16)} at offset ${reader.offset}`);
  }
  return reader.readUInt32();
}

function v6ReadTaggedFloat32(reader, expectedIndex) {
  const { index, tagType } = reader.readTag();
  if (index !== expectedIndex || tagType !== TAG_BYTE4) {
    throw new Error(`Expected tag index=${expectedIndex} type=Byte4(0x4), got index=${index} type=0x${tagType.toString(16)} at offset ${reader.offset}`);
  }
  return reader.readFloat32();
}

function v6ReadTaggedFloat64(reader, expectedIndex) {
  const { index, tagType } = reader.readTag();
  if (index !== expectedIndex || tagType !== TAG_BYTE8) {
    throw new Error(`Expected tag index=${expectedIndex} type=Byte8(0x8), got index=${index} type=0x${tagType.toString(16)} at offset ${reader.offset}`);
  }
  return reader.readFloat64();
}

/**
 * Read a tagged sub-block (Length4 tag) and return { startOffset, length }.
 * After reading, reader.offset is positioned at the start of the sub-block data.
 */
function v6ReadSubBlock(reader, expectedIndex) {
  const { index, tagType } = reader.readTag();
  if (index !== expectedIndex || tagType !== TAG_LENGTH4) {
    throw new Error(`Expected tag index=${expectedIndex} type=Length4(0xC), got index=${index} type=0x${tagType.toString(16)} at offset ${reader.offset}`);
  }
  const length = reader.readUInt32();
  const startOffset = reader.offset;
  return { startOffset, length };
}

/**
 * Try to read a tagged value; return undefined if the next tag does not match.
 */
function v6TryReadTaggedUInt32(reader, expectedIndex) {
  if (!reader.checkTag(expectedIndex, TAG_BYTE4)) return undefined;
  return v6ReadTaggedUInt32(reader, expectedIndex);
}

function v6TryReadTaggedFloat64(reader, expectedIndex) {
  if (!reader.checkTag(expectedIndex, TAG_BYTE8)) return undefined;
  return v6ReadTaggedFloat64(reader, expectedIndex);
}

/**
 * Parse a v6 point (version 2 format): float32 x, float32 y, uint16 speed,
 * uint16 width, uint8 direction, uint8 pressure = 14 bytes total.
 */
function v6ReadPointV2(reader) {
  const x = reader.readFloat32();
  const y = reader.readFloat32();
  const speed = reader.readUInt16();
  const width = reader.readUInt16();
  const direction = reader.readUInt8();
  const pressure = reader.readUInt8();
  return { x, y, speed, tilt: direction, width, pressure };
}

/**
 * Parse a v6 point (version 1 format): 6 x float32 = 24 bytes.
 * Used in older v6 files (current_version=1 on SceneLineItemBlock).
 */
function v6ReadPointV1(reader) {
  const x = reader.readFloat32();
  const y = reader.readFloat32();
  const speed = reader.readFloat32() * 4;
  const direction = 255 * reader.readFloat32() / (Math.PI * 2);
  const width = Math.round(reader.readFloat32() * 4);
  const pressure = reader.readFloat32() * 255;
  return { x, y, speed, tilt: direction, width, pressure };
}

/**
 * Parse a line from a SceneLineItemBlock's value sub-block.
 *
 * Format (tagged fields):
 *   tag 1, Byte4: tool (pen ID)
 *   tag 2, Byte4: color
 *   tag 3, Byte8: thickness_scale (float64)
 *   tag 4, Byte4: starting_length (float32)
 *   tag 5, Length4: sub-block of raw point data
 *   tag 6, ID: timestamp (ignored)
 *   tag 7, ID: move_id (optional, ignored)
 */
function v6ReadLine(reader, blockEnd, pointVersion) {
  const toolId = v6ReadTaggedUInt32(reader, 1);
  const colorId = v6ReadTaggedUInt32(reader, 2);
  const thicknessScale = v6ReadTaggedFloat64(reader, 3);
  const startingLength = v6ReadTaggedFloat32(reader, 4);

  // Read points sub-block
  const pointsBlock = v6ReadSubBlock(reader, 5);
  const pointDataEnd = pointsBlock.startOffset + pointsBlock.length;
  const pointSize = pointVersion === 1 ? 24 : 14;

  const points = [];
  while (reader.offset + pointSize <= pointDataEnd) {
    if (pointVersion === 1) {
      points.push(v6ReadPointV1(reader));
    } else {
      points.push(v6ReadPointV2(reader));
    }
  }

  // Skip any remaining bytes in the points sub-block
  if (reader.offset < pointDataEnd) {
    reader.skip(pointDataEnd - reader.offset);
  }

  // Skip remaining tagged fields (timestamp, move_id, etc.) until blockEnd
  if (reader.offset < blockEnd) {
    reader.skip(blockEnd - reader.offset);
  }

  // Map v6 pen ID to our brush ID
  const brushType = V6_PEN_TO_BRUSH[toolId] ?? toolId;

  return {
    brushType,
    color: colorId,
    baseSize: thicknessScale,
    points,
  };
}

/**
 * Parse all v6 blocks from the reader and extract line data into layers.
 *
 * The v6 scene tree structure:
 *   - SceneTreeBlock defines parent-child relationships between nodes
 *   - TreeNodeBlock provides labels/visibility for nodes (layers)
 *   - SceneGroupItemBlock links child nodes to parent nodes
 *   - SceneLineItemBlock contains actual line/stroke data
 *
 * We collect all lines and group them by their parent node ID. Each unique
 * parent becomes a layer in our output.
 */
function parseV6Layers(reader) {
  // Maps: parentId -> [lines]
  const linesByParent = new Map();
  // Track node labels for debug
  const nodeLabels = new Map();
  // Track group membership: childNodeId -> parentNodeId
  const nodeParents = new Map();
  // Track tree structure from SceneTreeBlock
  const treeNodes = new Map(); // treeId -> parentId

  while (reader.remaining() >= 8) {
    // Block format: 4-byte length + (length bytes of data) + 4-byte CRC32
    let blockLength;
    try {
      blockLength = reader.readUInt32();
    } catch {
      break;
    }

    if (blockLength < 4 || !reader.canRead(blockLength + 4)) break;

    const unknown = reader.readUInt8();
    const minVersion = reader.readUInt8();
    const currentVersion = reader.readUInt8();
    const blockType = reader.readUInt8();

    // blockLength includes the 4-byte sub-header (unknown + minVersion + currentVersion + blockType)
    // Data starts after the sub-header, and its size is blockLength - 4.
    const dataLength = blockLength - 4;
    const dataStart = reader.offset;
    const blockEnd = dataStart + dataLength;
    // CRC32 follows at blockEnd for 4 bytes

    try {
      switch (blockType) {
        case V6_BLOCK_SCENE_LINE_ITEM: {
          // SceneLineItemBlock: contains parent_id, item CRDT info, and line data
          const parentId = v6ReadTaggedId(reader, 1);
          const parentKey = `${parentId.part1}:${parentId.part2}`;

          // item_id (tag 2)
          v6ReadTaggedId(reader, 2);
          // left_id (tag 3)
          v6ReadTaggedId(reader, 3);
          // right_id (tag 4)
          v6ReadTaggedId(reader, 4);
          // deleted_length (tag 5)
          v6ReadTaggedUInt32(reader, 5);

          // Check for value sub-block (tag 6, Length4)
          if (reader.offset < blockEnd && reader.checkTag(6, TAG_LENGTH4)) {
            const valueBlock = v6ReadSubBlock(reader, 6);
            const valueEnd = valueBlock.startOffset + valueBlock.length;

            // First byte is item_type (should be 0x03 for line)
            const itemType = reader.readUInt8();

            if (itemType === 0x03) {
              // Determine point format version from block's currentVersion
              const pointVersion = currentVersion;
              try {
                const line = v6ReadLine(reader, valueEnd, pointVersion);
                if (!linesByParent.has(parentKey)) {
                  linesByParent.set(parentKey, []);
                }
                linesByParent.get(parentKey).push(line);
              } catch (err) {
                // Skip lines we can't parse
                console.warn(`[rmlines] v6: Failed to parse line data: ${err.message}`);
              }
            }

            // Ensure we advance to valueEnd
            if (reader.offset < valueEnd) {
              reader.offset = valueEnd;
            }
          }
          break;
        }

        case V6_BLOCK_TREE_NODE: {
          // TreeNodeBlock: read node_id and label
          try {
            const nodeId = v6ReadTaggedId(reader, 1);
            const nodeKey = `${nodeId.part1}:${nodeId.part2}`;
            // Try to read label (LWW string at tag 2)
            // Skip it -- we just note the node exists
            nodeLabels.set(nodeKey, true);
          } catch {
            // ignore parse errors in non-critical blocks
          }
          break;
        }

        case V6_BLOCK_SCENE_TREE: {
          // SceneTreeBlock: tree_id, node_id, is_update, parent_id
          try {
            const treeId = v6ReadTaggedId(reader, 1);
            const treeKey = `${treeId.part1}:${treeId.part2}`;
            // We could track the tree structure but for rendering
            // we just need the lines grouped by parent.
            treeNodes.set(treeKey, true);
          } catch {
            // ignore
          }
          break;
        }

        case V6_BLOCK_SCENE_GROUP_ITEM: {
          // SceneGroupItemBlock: links child nodes to parents
          try {
            const parentId = v6ReadTaggedId(reader, 1);
            const parentKey = `${parentId.part1}:${parentId.part2}`;
            // Track the relationship
            nodeParents.set(parentKey, true);
          } catch {
            // ignore
          }
          break;
        }

        // All other block types: skip
        default:
          break;
      }
    } catch (err) {
      // If any block parse fails, skip to end of block
      console.warn(`[rmlines] v6: Error parsing block type 0x${blockType.toString(16)}: ${err.message}`);
    }

    // Always advance reader to end of this block + 4-byte CRC32
    reader.offset = blockEnd + 4;
  }

  // Convert linesByParent map into layers array
  // Each unique parent ID becomes a layer
  const layers = [];
  if (linesByParent.size === 0) {
    // No lines found -- return a single empty layer
    layers.push({ lines: [] });
  } else {
    for (const [, lines] of linesByParent) {
      layers.push({ lines });
    }
  }

  return layers;
}

// ---------- public: parseRmFile ----------

/**
 * Parse a .rm binary buffer into structured data.
 *
 * @param {Buffer} buffer - Raw .rm file contents
 * @returns {{ version: number, layers: Array<{ lines: Array<{ brushType: number, color: number, baseSize: number, points: Array<{ x: number, y: number, speed: number, tilt: number, width: number, pressure: number }> }> }> }}
 */
export function parseRmFile(buffer) {
  const reader = new BinaryReader(buffer);
  const version = parseHeader(reader);

  let layers;
  if (version === 3) {
    layers = parseV3Layers(reader);
  } else if (version === 5) {
    layers = parseV5Layers(reader);
  } else if (version === 6) {
    layers = parseV6Layers(reader);
  } else {
    throw new Error(`Unsupported .rm version: ${version}`);
  }

  return { version, layers };
}

// ---------- rendering ----------

/**
 * Render parsed layers to a canvas and return PNG buffer.
 * @param {Array} layers
 * @param {number} [scale=1]
 * @param {number} [version=3] - .rm version; v6 uses centered x coordinates
 */
function renderLayers(layers, scale = 1, version = 3) {
  if (!createCanvas) throw new Error('The "canvas" package is required for rendering. Install it: npm install canvas');

  const w = Math.round(RM_WIDTH * scale);
  const h = Math.round(RM_HEIGHT * scale);
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');

  // White background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.scale(scale, scale);

  // v6 uses x coordinates centered around 0 (-702 to +702)
  const xOffset = version === 6 ? RM_WIDTH / 2 : 0;

  for (const layer of layers) {
    for (const line of layer.lines) {
      const brush = getBrush(line.brushType);

      // Skip erasers and erase-all
      if (brush.skip) continue;

      const strokeColor = COLOR_MAP[line.color] ?? '#000000';
      const alpha = brush.alpha;
      const { points } = line;

      if (points.length === 0) continue;

      // For a single point, draw a dot
      if (points.length === 1) {
        const pt = points[0];
        const r = Math.max(0.5, (pt.width * line.baseSize * brush.widthScale) / 4);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = strokeColor;
        ctx.beginPath();
        ctx.arc(pt.x + xOffset, pt.y, r, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      // Draw segments between consecutive points with per-segment width.
      // This gives pressure-sensitive rendering.
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = strokeColor;

      for (let i = 1; i < points.length; i++) {
        const prev = points[i - 1];
        const curr = points[i];

        // Width from the point's pressure-derived width field,
        // scaled by the brush base size and brush type multiplier.
        const segWidth = Math.max(
          0.4,
          ((prev.width + curr.width) / 2) * (line.baseSize / 2) * brush.widthScale * 0.5
        );

        ctx.lineWidth = segWidth;
        ctx.beginPath();
        ctx.moveTo(prev.x + xOffset, prev.y);
        ctx.lineTo(curr.x + xOffset, curr.y);
        ctx.stroke();
      }
    }
  }

  ctx.globalAlpha = 1.0;
  return canvas.toBuffer('image/png');
}

/**
 * Render an error message onto a white PNG at native resolution.
 */
function renderErrorPng(message) {
  if (!createCanvas) throw new Error('The "canvas" package is required for rendering. Install it: npm install canvas');

  const canvas = createCanvas(RM_WIDTH, RM_HEIGHT);
  const ctx = canvas.getContext('2d');

  // White background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, RM_WIDTH, RM_HEIGHT);

  // Error text
  ctx.fillStyle = '#CC0000';
  ctx.font = 'bold 28px sans-serif';
  ctx.fillText('Rendering Error', 40, 80);

  ctx.fillStyle = '#333333';
  ctx.font = '20px sans-serif';

  // Word-wrap the message
  const maxWidth = RM_WIDTH - 80;
  const words = message.split(' ');
  let currentLine = '';
  let y = 130;

  for (const word of words) {
    const test = currentLine ? `${currentLine} ${word}` : word;
    const metrics = ctx.measureText(test);
    if (metrics.width > maxWidth && currentLine) {
      ctx.fillText(currentLine, 40, y);
      y += 30;
      currentLine = word;
    } else {
      currentLine = test;
    }
  }
  if (currentLine) {
    ctx.fillText(currentLine, 40, y);
  }

  return canvas.toBuffer('image/png');
}

// ---------- public: renderRmToPng (async, primary API) ----------

/**
 * Render a .rm binary buffer to a PNG image buffer.
 * On any parse/render failure, returns a white PNG with error text.
 *
 * @param {Buffer} buffer - Raw .rm file contents
 * @returns {Promise<Buffer>} PNG image buffer
 */
export async function renderRmToPng(buffer) {
  try {
    const { version, layers } = parseRmFile(buffer);
    return renderLayers(layers, 1, version);
  } catch (err) {
    console.warn('[rmlines] Failed to render .rm file:', err.message);
    return renderErrorPng(err.message);
  }
}

// ---------- public: renderRmToPNG (sync, legacy compat) ----------

/**
 * Synchronous render -- kept for backward compatibility with existing callers.
 * Returns PNG buffer or null on failure (original behavior).
 *
 * @param {Buffer} rmBuffer - Raw .rm file contents
 * @param {number} [scale=1] - Output scale factor
 * @returns {Buffer|null}
 */
export function renderRmToPNG(rmBuffer, scale = 1) {
  try {
    const { version, layers } = parseRmFile(rmBuffer);
    return renderLayers(layers, scale, version);
  } catch (err) {
    console.warn('[rmlines] Parse error:', err.message);
    return null;
  }
}
