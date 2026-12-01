import { assert, test } from 'orca/testing'
import { encodeQrMatrix, renderQrSvg } from './qr.ts'

test('encodes QR matrices with valid finder patterns across short and medium payloads', () => {
  const short = encodeQrMatrix('hello')
  assert.equal(short.version, 1)
  assert.equal(short.size, 21)
  // Top-left 7x7 finder outer ring
  assert.equal(short.modules[0], 1)
  assert.equal(short.modules[6], 1)
  assert.equal(short.modules[3 * short.size + 3], 1)

  const shareUrl =
    'https://orca-remote.example.com/#pair=eyJ2IjoxLCJyIjoid3NzOi8vcmVsYXkuc2hhYmkuaWQvd3MiLCJzIjoiNWt4VU5EMmFrcGpwWEI0Y2o4NEZzR2c2S2dBX3VCczNMS3VXWC1HN3YwNCIsInAiOiJhYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0NSIsImUiOjE3OTYxMjM0NTYwMDB9'
  const medium = encodeQrMatrix(shareUrl)
  assert.ok(medium.version >= 8 && medium.version <= 14)
  assert.equal(medium.size, medium.version * 4 + 17)

  const svg = renderQrSvg(shareUrl, 196)
  assert.ok(svg.startsWith('<svg '))
  assert.ok(svg.includes('fill="#ffffff"'))
  assert.ok(svg.includes('shape-rendering="crispEdges"'))
  assert.ok(svg.includes('<path d="M'))
})
