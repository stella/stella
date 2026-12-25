FROM postgres:18.7@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579

COPY docker/postgres/prod-parity.conf /etc/postgresql/prod-parity.conf
COPY docker/postgres/init.sql /docker-entrypoint-initdb.d/init.sql
COPY docker/postgres/server.conf /etc/postgresql/server.conf

CMD ["postgres", "-c", "config_file=/etc/postgresql/server.conf"]
