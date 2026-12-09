ARG NODE_IMAGE=node:24.18.0-bookworm
ARG JENKINS_IMAGE=jenkins/jenkins:2.580.3-alpine-jdk21
FROM ${NODE_IMAGE} AS javascript
FROM ${JENKINS_IMAGE}

USER root
COPY --from=javascript /usr/local/bin/node /usr/local/bin/node
COPY --from=javascript /usr/bin/openssl /usr/local/bin/openssl
COPY --from=javascript /etc/ssl/openssl.cnf /usr/lib/ssl/openssl.cnf
COPY --from=javascript /usr/local/lib/node_modules/ /usr/local/lib/node_modules/
COPY --from=javascript /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2
COPY --from=javascript /lib/x86_64-linux-gnu/libc.so.6 /lib/x86_64-linux-gnu/libdl.so.2 /lib/x86_64-linux-gnu/libm.so.6 /lib/x86_64-linux-gnu/libpthread.so.0 /lib/x86_64-linux-gnu/libgcc_s.so.1 /lib/x86_64-linux-gnu/libstdc++.so.6 /lib/x86_64-linux-gnu/
COPY --from=javascript /lib/x86_64-linux-gnu/libssl.so.3 /lib/x86_64-linux-gnu/libcrypto.so.3 /lib/x86_64-linux-gnu/
COPY --from=javascript /lib/x86_64-linux-gnu/librt.so.1 /lib/x86_64-linux-gnu/libresolv.so.2 /lib/x86_64-linux-gnu/
ENV npm_config_libc=glibc
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && node --version && npm --version && openssl version
COPY deploy/r5-environment/jenkins-init.groovy /usr/share/jenkins/ref/init.groovy.d/10-security.groovy
COPY deploy/r5-ci/jenkins-jobs.groovy /usr/share/jenkins/ref/init.groovy.d/20-jobs.groovy
COPY deploy/r5-ci/*.sh /opt/r5-ci/
USER jenkins
