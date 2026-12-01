FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    # git \
    # unzip \
    python3 \
    python-is-python3 \
    python3-pip \
    # tmux \
    xvfb \
    xauth \
    libgl1-mesa-dev \
    libgles2-mesa-dev \
    libosmesa6-dev \
    build-essential \
    libcairo2-dev \
    libpango1.0-dev \
    libjpeg-dev \
    libgif-dev \
    librsvg2-dev \
    libxi-dev \
    libxinerama-dev \
    libxrandr-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json .
COPY patches ./patches
RUN npm ci

COPY . .

# A volume mounted at /app/bots (where memory and the spend log live) hides everything the image
# has there, including the two code templates the bot reads at start, and the bot crashes without
# them. Keep a copy outside bots/ and put it back on every start.
RUN mkdir -p /app/.bot-templates && cp bots/execTemplate.js bots/lintTemplate.js /app/.bot-templates/

# node main.js runs as the container's main process (exec, not npm start), so it gets the SIGTERM
# that stops the container and can let the agents save first: npm passed it to the "sh -c" it runs,
# which ended without passing it on.
#
# Sight (allow_vision): the camera renders with WebGL, which needs a display. A virtual one (Xvfb)
# runs in the background; node still gets the SIGTERM. If Xvfb can't start, the bot runs without
# sight and says so when asked to look.
CMD ["sh", "-c", "mkdir -p bots && cp -f /app/.bot-templates/*.js bots/ && (Xvfb :99 -screen 0 1280x1024x24 -nolisten tcp >/dev/null 2>&1 &) && export DISPLAY=:99 && exec node main.js"]
