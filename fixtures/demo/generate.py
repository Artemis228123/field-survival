"""Regenerate the public fixture with Google's compiler and Python runtime."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
from importlib.metadata import version

import google.protobuf
from google.protobuf import descriptor_pb2, descriptor_pool, json_format, message_factory


HERE = Path(__file__).resolve().parent
ROLES = ("writer", "relay", "reader")
ROOT = "rollout.Shipment"
CAPTURES = {
    "capture.bin": "089601120f0a0344454e10003a0652422d3438321a04017f8001",
    # Two Delivery records and two packed chunks. Field 20 is unknown to every version.
    "merge.bin": "08960112050a0344454e1a02017f120a10003a0652422d3438321a028001a00109",
}


def build_types():
    result = {}
    for role in ROLES:
        subprocess.run([
            sys.executable, "-m", "grpc_tools.protoc", f"-I{role}", "--include_imports",
            f"--descriptor_set_out={role}.pb", "shipment.proto",
        ], cwd=HERE, check=True)
        pool = descriptor_pool.DescriptorPool()
        descriptor = descriptor_pb2.FileDescriptorSet.FromString((HERE / f"{role}.pb").read_bytes())
        for file in descriptor.file:
            pool.Add(file)
        result[role] = message_factory.GetMessageClass(pool.FindMessageTypeByName(ROOT))
    return result


def snapshot(message):
    return {
        "json": json_format.MessageToDict(message),
        "presence": {
            "delivery": message.HasField("delivery"),
            **{name: message.delivery.HasField(name)
               for name in ("signed_for", "handoff_code", "receiving_dock")},
        },
    }


def main():
    if google.protobuf.__version__ != "6.33.0" or version("grpcio-tools") != "1.76.0":
        raise SystemExit("Install the pinned fixture tools before running this recipe")
    compiler = subprocess.check_output([sys.executable, "-m", "grpc_tools.protoc", "--version"], text=True).strip()
    types = build_types()
    outputs = {}
    for name, capture_hex in CAPTURES.items():
        capture = bytes.fromhex(capture_hex)
        (HERE / name).write_bytes(capture)
        relay = types["relay"].FromString(capture)
        binary = relay.SerializeToString(deterministic=True)
        projection = json_format.MessageToDict(relay)
        gateway = json_format.ParseDict(projection, types["relay"]()).SerializeToString(deterministic=True)
        outputs[name] = {
            "sha256": hashlib.sha256(capture).hexdigest(),
            "relayProjection": projection,
            "binaryHex": binary.hex(),
            "gatewayHex": gateway.hex(),
            "binaryReader": snapshot(types["reader"].FromString(binary)),
            "gatewayReader": snapshot(types["reader"].FromString(gateway)),
        }
    (HERE / "oracle.json").write_bytes((json.dumps({
        "runtime": f"google.protobuf {google.protobuf.__version__}",
        "compiler": compiler,
        "descriptorSha256": {role: hashlib.sha256((HERE / f"{role}.pb").read_bytes()).hexdigest()
                             for role in ROLES},
        "captures": outputs,
    }, indent=2) + "\n").encode("utf-8"))


if __name__ == "__main__":
    main()
