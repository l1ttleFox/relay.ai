"""Run a deployment shell script over SSH; credentials are supplied via environment."""
import base64
import hashlib
import os
import sys
import paramiko

sys.stdout.reconfigure(encoding='utf-8')

class PinnedKey(paramiko.MissingHostKeyPolicy):
    def missing_host_key(self, client, hostname, key):
        fingerprint = base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip('=')
        if fingerprint != 'JK73/+0mR1YfbTN8XbD517w1rDyj7Zf9Bz+KlKkJVTs':
            raise RuntimeError('SSH host key mismatch')

client = paramiko.SSHClient()
client.set_missing_host_key_policy(PinnedKey())
try:
    client.connect('185.252.147.140', username='root', password=os.environ['RELAY_SSH_PASSWORD'],
                   timeout=20, look_for_keys=False, allow_agent=False)
    if sys.argv[1] == 'upload':
        with client.open_sftp() as sftp:
            sftp.put(sys.argv[2], sys.argv[3])
    else:
        with open(sys.argv[1], encoding='utf-8') as f:
            script = f.read()
        stdin, stdout, stderr = client.exec_command('bash -se', timeout=600)
        stdin.write(script)
        stdin.channel.shutdown_write()
        print(stdout.read().decode(errors='replace'))
        print(stderr.read().decode(errors='replace'), file=sys.stderr)
        sys.exit(stdout.channel.recv_exit_status())
finally:
    client.close()
