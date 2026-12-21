# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f docker/Dockerfile -t pi-evoresearch:dev .
FROM debian:13-slim

ENV LANG=C.UTF-8

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        bash \
        build-essential \
        ca-certificates \
        tmux \
        neovim \
        clang \
        cmake \
        curl \
        gdb \
        git \
        git-lfs \
        jq \
        libssl-dev \
        lld \
        llvm \
        ninja-build \
        openssh-client \
        pkg-config \
        procps \
        ripgrep \
        sudo \
        unzip \
        xz-utils \
    && rm -rf /var/lib/apt/lists/*

ARG USER_UID=1000
ARG USER_GID=1000
RUN groupadd --gid "${USER_GID}" pi \
    && useradd --uid "${USER_UID}" --gid pi --create-home --shell /bin/bash pi \
    && printf '%s\n' 'pi ALL=(ALL:ALL) NOPASSWD: ALL' > /etc/sudoers.d/pi \
    && chmod 0440 /etc/sudoers.d/pi \
    && visudo -cf /etc/sudoers.d/pi \
    && mkdir /workspace \
    && chown pi:pi /workspace

USER pi:pi
WORKDIR /home/pi
# Load the shell configuration written by the official installers.
SHELL ["/bin/bash", "-o", "pipefail", "-ic"]

RUN curl -fsSL https://fnm.vercel.app/install | bash \
    && source ~/.bashrc \
    && fnm install --lts

RUN curl -fsSL https://get.pnpm.io/install.sh \
    | env ENV="$HOME/.bashrc" SHELL=/bin/bash bash -

ARG PYTHON_VERSION=3.12
RUN curl -LsSf https://astral.sh/uv/install.sh | sh \
    && source ~/.bashrc \
    && uv python install "${PYTHON_VERSION}" --default

RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y

RUN git lfs install --skip-repo

ARG PI_VERSION=1.10.0
ARG PI_WEB_ACCESS_VERSION=0.49.0
ARG PI_POWERLINE_FOOTER_VERSION=0.22.0
RUN pnpm --config.minimumReleaseAge=0 add -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && pi install "npm:pi-web-access@${PI_WEB_ACCESS_VERSION}" \
    && pi install "npm:pi-powerline-footer@${PI_POWERLINE_FOOTER_VERSION}"

COPY --chown=pi:pi package.json pnpm-lock.yaml pnpm-workspace.yaml /opt/pi-evoresearch/
COPY --chown=pi:pi packages/subagents/package.json /opt/pi-evoresearch/packages/subagents/package.json
COPY --chown=pi:pi packages/background-bash/package.json /opt/pi-evoresearch/packages/background-bash/package.json
COPY --chown=pi:pi web/package.json /opt/pi-evoresearch/web/package.json
WORKDIR /opt/pi-evoresearch
RUN pnpm install --frozen-lockfile

COPY --chown=pi:pi . .
RUN pnpm build && pi install /opt/pi-evoresearch

WORKDIR /workspace
VOLUME ["/home/pi/.pi"]
CMD ["bash", "-i"]
