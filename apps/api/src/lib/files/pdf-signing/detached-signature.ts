import * as asn1js from "asn1js";
import * as pkijs from "pkijs";

import { createSha256, sha256Bytes } from "@stll/sha256/bun";

import type { PdfSigningSignatureAlgorithm } from "@/api/lib/files/pdf-signing/certificate";

const DATA = "1.2.840.113549.1.7.1";
const SIGNED_DATA = "1.2.840.113549.1.7.2";
const CONTENT_TYPE = "1.2.840.113549.1.9.3";
const MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const SIGNING_CERTIFICATE_V2 = "1.2.840.113549.1.9.16.2.47";
const SIGNATURE_TIMESTAMP = "1.2.840.113549.1.9.16.2.14";
const SHA256 = "2.16.840.1.101.3.4.2.1";
const SIGNATURE_OIDS = {
  "RSASSA-PKCS1-v1_5": "1.2.840.113549.1.1.11",
  ECDSA: "1.2.840.10045.4.3.2",
} as const satisfies Record<PdfSigningSignatureAlgorithm, string>;

export const reservedRevision = (
  bytes: Uint8Array,
  offset: number,
  capacity: number,
) => {
  const end = offset + 2 * capacity + 2;
  const digest = createSha256()
    .update(bytes.subarray(0, offset))
    .update(bytes.subarray(end))
    .digest();
  return {
    digest,
    fill: (der: Uint8Array) => {
      if (der.length > capacity) {
        return null;
      }
      bytes.set(Buffer.from(der.toHex(), "ascii"), offset + 1);
      return bytes;
    },
  };
};

const octets = (value: Uint8Array) =>
  new asn1js.OctetString({ valueHex: new Uint8Array(value).buffer });

type DetachedSignatureOptions = {
  certificate: Uint8Array;
  certificateChain: Uint8Array[];
  signatureAlgorithm: PdfSigningSignatureAlgorithm;
  digest: Uint8Array;
};

/** RFC 5652 signs the DER SET, including its universal tag. The CMS envelope
 * carries the same attributes with the implicit context-specific tag instead. */
export const detachedSignature = ({
  certificate,
  certificateChain,
  signatureAlgorithm,
  digest,
}: DetachedSignatureOptions) => {
  const signer = pkijs.Certificate.fromBER(new Uint8Array(certificate));
  const attributes = [
    new pkijs.Attribute({
      type: CONTENT_TYPE,
      values: [new asn1js.ObjectIdentifier({ value: DATA })],
    }),
    new pkijs.Attribute({ type: MESSAGE_DIGEST, values: [octets(digest)] }),
    new pkijs.Attribute({
      type: SIGNING_CERTIFICATE_V2,
      values: [
        new asn1js.Sequence({
          value: [
            new asn1js.Sequence({
              value: [
                new asn1js.Sequence({
                  value: [octets(sha256Bytes(certificate))],
                }),
              ],
            }),
          ],
        }),
      ],
    }),
  ].toSorted((a, b) =>
    Buffer.compare(
      Buffer.from(a.toSchema().toBER(false)),
      Buffer.from(b.toSchema().toBER(false)),
    ),
  );
  const signedAttributes = new Uint8Array(
    new asn1js.Set({ value: attributes.map((a) => a.toSchema()) }).toBER(false),
  );
  const digestAlgorithm = new pkijs.AlgorithmIdentifier({
    algorithmId: SHA256,
  });
  const encode = (signature: Uint8Array, token?: Uint8Array) => {
    const info = new pkijs.SignerInfo({
      version: 1,
      sid: new pkijs.IssuerAndSerialNumber({
        issuer: signer.issuer,
        serialNumber: signer.serialNumber,
      }),
      digestAlgorithm,
      signedAttrs: new pkijs.SignedAndUnsignedAttributes({
        type: 0,
        attributes,
      }),
      signatureAlgorithm: new pkijs.AlgorithmIdentifier({
        algorithmId: SIGNATURE_OIDS[signatureAlgorithm],
        ...(signatureAlgorithm === "RSASSA-PKCS1-v1_5" && {
          algorithmParams: new asn1js.Null(),
        }),
      }),
      signature: octets(signature),
      ...(token && {
        unsignedAttrs: new pkijs.SignedAndUnsignedAttributes({
          type: 1,
          attributes: [
            new pkijs.Attribute({
              type: SIGNATURE_TIMESTAMP,
              values: [
                pkijs.ContentInfo.fromBER(new Uint8Array(token)).toSchema(),
              ],
            }),
          ],
        }),
      }),
    });
    const data = new pkijs.SignedData({
      version: 1,
      digestAlgorithms: [digestAlgorithm],
      encapContentInfo: new pkijs.EncapsulatedContentInfo({
        eContentType: DATA,
      }),
      certificates: [certificate, ...certificateChain]
        .toSorted((a, b) => Buffer.compare(a, b))
        .map((der) => pkijs.Certificate.fromBER(new Uint8Array(der))),
      signerInfos: [info],
    });
    return new Uint8Array(
      new pkijs.ContentInfo({
        contentType: SIGNED_DATA,
        content: data.toSchema(),
      })
        .toSchema()
        .toBER(false),
    );
  };
  return { signedAttributes, encode };
};
