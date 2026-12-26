FROM alpine:3.21
RUN apk add --no-cache openssh-server openssh-sftp-server \
 && ssh-keygen -A \
 && adduser -D deploy && echo 'deploy:*' | chpasswd -e \
 && mkdir -p /var/www && chown deploy /var/www
CMD ["/usr/sbin/sshd", "-D", "-e", "-o", "PasswordAuthentication=no", "-o", "AllowTcpForwarding=yes"]
