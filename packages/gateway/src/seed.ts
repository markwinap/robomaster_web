/**
 * The random-access point this stream does not have.
 *
 * The S1 encoder never emits an IDR (dji_robomaster_re NOTES/14 1.4.2): it does a
 * rolling intra refresh over 45 frames, so the only "key" chunks on the wire are
 * P-slices prefixed with SPS+PPS. A browser will not start from one — Chromium's
 * WebCodecs validator refuses the chunk outright and Safari's decoder dies with
 * "Decoder failure". So the gateway supplies the IDR the encoder withholds: it is
 * prefixed to the video stream, the browser decodes it, and the robot's own P
 * slices then decode against it until the rolling intra refresh replaces it 1.8 s
 * later.
 *
 * It has to come from a real encoder. A hand-crafted all-I_16x16 zero-residual
 * IDR is legal — libavcodec decodes it — but Chromium and Safari both decode
 * H.264 through VideoToolbox, and VideoToolbox answers it with
 * kVTVideoDecoderBadDataErr (-12909). Verified with a native probe: the same
 * parameter sets, the same robot access units after it, only the IDR differs.
 *
 * One black frame, 1280x720, High @ level 4.1 (profile_idc 0x64), 8 slices, from
 * libx264: level=41:bframes=0:keyint=1:scenecut=0:ref=1. The robot encodes Main @
 * 4.1, so the seed's parameter sets are not the stream's — which is why the
 * gateway follows the seed with the stream's own SPS and PPS (server.ts).
 * Annex-B, so it rides the same tag-0x00 path as the robot's own bytes and the
 * portal's AnnexBParser frames it like any other chunk.
 */

/** sha256 of the bytes below — pinned by test/seed.test.ts */
export const SEED_SHA256 = 'f2d07bc4379c13cdcd3f1e453258905af29dd1ede211a6f0066ca0fed2590a2c';

/**
 * The seed's access unit delimiter, appended after the IDR.
 *
 * The robot writes an AUD in front of every access unit, and the browser's parser
 * uses that as the boundary that closes a unit. The seed has no AUD of its own, so
 * without this its unit stays open until the robot's next AUD arrives — and a
 * client that joined mid-picture gets the robot's slices appended to the seed's,
 * producing one chunk with two parameter sets and two pictures, which both
 * platform decoders reject. The seed has to delimit itself. These are the robot's
 * own AUD bytes copied verbatim; the content is not what matters, only that the
 * boundary exists — the decoder ignores an AUD's pic_type, and the robot's own
 * AUDs declare P for units that contain intra slices.
 */
export const SEED_TAIL: Buffer = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0x10, 0x00, 0x00]);

export const SEED_ANNEXB: Buffer = Buffer.from(
  '0000000167641029acb80a00b74200000300020000030064080000000168ee0f2c8b0000' +
  '000165888404affee8c9fccb2e45b8f51b0d1c18af2ebda71cc23d1d30eaf51ca3e4368c' +
  '45e5110c000003000003000003000003000823fccebce0d5fd07709000000300001f2000' +
  '18c00022a00042c00143000000016500f0888404affee8c9fccb2e45b8f51b0d1c18af2e' +
  'bda71cc23d1d30eaf51ca3e4368c45e5110c000003000003000003000003000823fccebc' +
  'e0d5fd07709000000300001f200018c00022a00060410000000165006e2221012bfffee8' +
  'c9fccb2e45b8f51b0d1c18af2ebda71cc23d1d30eaf51ca3e4368c45e5110c0000030000' +
  '03000003000003000823fccebce0d5fd07709000000300001f200018c00022a00042c001' +
  '430000000165002a8888404afffee8c9fccb2e45b8f51b0d1c18af2ebda71cc23d1d30ea' +
  'f51ca3e4368c45e5110c000003000003000003000003000823fccebce0d5fd0770900000' +
  '0300001f200018c00022a00042c00143000000016500398888404afffee8c9fccb2e45b8' +
  'f51b0d1c18af2ebda71cc23d1d30eaf51ca3e4368c45e5110c0000030000030000030000' +
  '03000823fccebce0d5fd07709000000300001f200018c00022a000604100000001650011' +
  '82221012bffee8c9fccb2e45b8f51b0d1c18af2ebda71cc23d1d30eaf51ca3e4368c45e5' +
  '110c000003000003000003000003000823fccebce0d5fd07709000000300001f200018c0' +
  '0022a00042c001430000000165001542221012bffee8c9fccb2e45b8f51b0d1c18af2ebd' +
  'a71cc23d1d30eaf51ca3e4368c45e5110c000003000003000003000003000823fccebce0' +
  'd5fd07709000000300001f200018c00022a00060410000000165001862221012bffee8c9' +
  'fccb2e45b8f51b0d1c18af2ebda71cc23d1d30eaf51ca3e4368c45e5110c000003000003' +
  '000003000003000823fccebce0d5fd07709000000300001f200018c00022a00042c00143',
  'hex');
