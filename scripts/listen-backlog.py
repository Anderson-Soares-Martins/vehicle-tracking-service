import json
import socket
import struct
import sys

NETLINK_SOCK_DIAG = 4
SOCK_DIAG_BY_FAMILY = 20
NLM_F_REQUEST_DUMP = 0x301
NLMSG_ERROR = 2
NLMSG_DONE = 3
TCP_LISTEN = 10

connection = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, NETLINK_SOCK_DIAG)
request = struct.pack("=BBBBI", socket.AF_INET, socket.IPPROTO_TCP, 0, 0, 1 << TCP_LISTEN) + bytes(48)
connection.send(struct.pack("=IHHII", 16 + len(request), SOCK_DIAG_BY_FAMILY, NLM_F_REQUEST_DUMP, 1, 0) + request)

listening = []
finished = False
while not finished:
    data = connection.recv(65536)
    offset = 0
    while offset < len(data):
        length, kind = struct.unpack_from("=IH", data, offset)
        if kind == NLMSG_DONE:
            finished = True
            break
        if kind == NLMSG_ERROR:
            sys.exit("sock_diag answered with an error")
        body = offset + 16
        port = struct.unpack_from(">H", data, body + 4)[0]
        accept_queue, backlog = struct.unpack_from("=II", data, body + 56)
        listening.append({"port": port, "acceptQueue": accept_queue, "backlog": backlog})
        offset += (length + 3) & ~3

print(json.dumps(listening))
