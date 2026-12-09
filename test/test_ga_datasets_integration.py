"""Real loopback HTTP: Warehouse route + RSA capability + Python archive client.

Run with GA_LAUNCHER_SOURCE pointing at the launcher checkout and NODE_PATH at an
existing Warehouse node_modules. This test installs nothing and uses no cloud,
production database, production credentials, or actual dataset content.
"""

import io
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock
import zipfile


class DatasetHttpIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        configured = os.environ.get("GA_LAUNCHER_SOURCE")
        if not configured:
            raise RuntimeError("Set GA_LAUNCHER_SOURCE to the launcher checkout.")
        cls.launcher = Path(configured).resolve(strict=True)
        sys.path.insert(0, str(cls.launcher))
        import brainlife_data
        cls.data = brainlife_data
        cls.temp = tempfile.TemporaryDirectory(prefix="ga-http-integration-")
        cls.root = Path(cls.temp.name).resolve()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.contents = {}
        for number, compressed in [(1, False), (2, True)]:
            content = ("non-S3 archive fixture %d\n" % number).encode()
            cls.contents[number] = content
            with tarfile.open(cls.root / ("fixture.tar.gz" if compressed else "fixture.tar"),
                              "w:gz" if compressed else "w") as archive:
                entry = tarfile.TarInfo("wrapper/nested/payload.bin")
                entry.size = len(content)
                archive.addfile(entry, io.BytesIO(content))
        cls.contents[3] = b"non-S3 XNAT ZIP fixture\n"
        with zipfile.ZipFile(cls.root / "fixture.zip", "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("wrapper/nested/payload.bin", cls.contents[3])
        script = Path(__file__).parent / "fixtures" / "ga-datasets-server.js"
        cls.server = subprocess.Popen(["node", str(script), str(cls.launcher), str(cls.root)],
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        cls.addClassCleanup(cls.stop_server)
        readable, _, _ = select.select([cls.server.stdout], [], [], 10)
        if not readable:
            raise RuntimeError("Loopback fixture did not start within ten seconds.")
        line = cls.server.stdout.readline()
        if not line:
            diagnostic = cls.server.stderr.read(4096)
            if "local fixture server failed:" in diagnostic:
                raise RuntimeError(diagnostic.strip())
            raise RuntimeError("Loopback fixture failed to start; check NODE_PATH dependencies.")
        port = json.loads(line)["port"]
        if type(port) is not int or not 1 <= port <= 65535:
            raise RuntimeError("Invalid loopback fixture port.")
        cls.api = "http://127.0.0.1:%d/api/warehouse/ga/datasets" % port

    @classmethod
    def stop_server(cls):
        if cls.server.poll() is None:
            cls.server.terminate()
            try:
                cls.server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                cls.server.kill()
                cls.server.wait(timeout=5)
        cls.server.stdout.close()
        cls.server.stderr.close()

    def setUp(self):
        self.access = self.root / "access.json"
        shutil.copyfile(self.root / "access-valid.json", self.access)
        self.access.chmod(0o600)
        self.destination = self.root / self.id().split(".")[-1]
        # Override only constants inside this test. urllib and the HTTP transport
        # remain real; production's fixed HTTPS origin is unchanged.
        self.api_patch = mock.patch.object(self.data, "API", self.api)
        self.access_patch = mock.patch.object(self.data, "ACCESS_FILE", self.access)
        self.api_patch.start()
        self.access_patch.start()
        self.addCleanup(self.api_patch.stop)
        self.addCleanup(self.access_patch.stop)

    def test_real_http_pagination_lists_only_authorized_project_metadata(self):
        first = self.data.datasets(limit=2)
        second = self.data.datasets(limit=2, cursor=first["next_cursor"])
        self.assertEqual([item["_id"] for item in first["datasets"] + second["datasets"]],
                         ["%024d" % number for number in range(1, 5)])
        self.assertEqual(first["next_cursor"], "%024d" % 2)
        self.assertIsNone(second["next_cursor"])
        for dataset in first["datasets"] + second["datasets"]:
            self.assertNotIn("storage_config", dataset)
            self.assertNotIn("archive", dataset)
            self.assertNotIn("project", dataset)

    def test_non_s3_tar_gzip_and_zip_download_through_route_and_extract(self):
        for number in (1, 2, 3):
            dataset_id = "%024d" % number
            with self.subTest(storage=("osiris", "copy", "xnat")[number - 1]):
                target = self.data.download(dataset_id, self.destination)
                self.assertEqual(target, self.destination / dataset_id)
                self.assertEqual((target / "wrapper/nested/payload.bin").read_bytes(), self.contents[number])
        self.assertEqual(sorted(path.name for path in self.destination.iterdir()),
                         ["%024d" % number for number in (1, 2, 3)])
        self.assertFalse((self.root / "untrusted-name").exists())

    def test_cross_project_download_is_404_and_leaves_no_partial_files(self):
        with self.assertRaises(self.data.DatasetError) as error:
            self.data.download("%024d" % 5, self.destination)
        self.assertEqual(str(error.exception), self.data.HTTP_ERRORS[404])
        self.assertEqual(list(self.destination.iterdir()), [])

    def test_unsupported_backend_is_409_and_leaves_no_partial_files(self):
        with self.assertRaises(self.data.DatasetError) as error:
            self.data.download("%024d" % 4, self.destination)
        self.assertEqual(str(error.exception), self.data.HTTP_ERRORS[409])
        self.assertEqual(list(self.destination.iterdir()), [])

    def test_server_rejects_real_expired_rsa_capability_with_401(self):
        shutil.copyfile(self.root / "access-expired.json", self.access)
        with self.assertRaises(self.data.DatasetError) as error:
            self.data.datasets()
        self.assertEqual(str(error.exception), self.data.HTTP_ERRORS[401])

    def test_valid_signature_with_wrong_project_is_rejected_by_live_authorization(self):
        shutil.copyfile(self.root / "access-other-project.json", self.access)
        with self.assertRaises(self.data.DatasetError) as error:
            self.data.datasets()
        self.assertEqual(str(error.exception), self.data.HTTP_ERRORS[403])

    def test_rotated_access_file_is_used_by_next_real_http_request(self):
        shutil.copyfile(self.root / "access-expired.json", self.access)
        with self.assertRaises(self.data.DatasetError):
            self.data.datasets()
        replacement = self.root / "replacement.json"
        shutil.copyfile(self.root / "access-valid.json", replacement)
        os.replace(replacement, self.access)
        self.assertEqual(len(self.data.datasets()["datasets"]), 4)


if __name__ == "__main__":
    unittest.main()
