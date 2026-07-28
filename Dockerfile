# ── STAGE 1: BUILD ──────────────────────────────
# Use official Node.js image as our base
FROM node:20-alpine AS builder

# Set the working directory inside the container
WORKDIR /app

# Copy package files first (for layer caching)
COPY package*.json ./

# Install ALL dependencies including devDependencies
RUN npm ci

# Copy the rest of your source code
COPY . .

# Compile TypeScript to JavaScript
RUN npm run build 


# ── STAGE 2: PRODUCTION ─────────────────────────
# Start fresh with a clean Node.js image
FROM node:20-alpine AS production

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install ONLY production dependencies (no TypeScript etc)
RUN npm ci --only=production

# Copy only the compiled dist from Stage 1
COPY --from=builder /app/dist ./dist

# Tell Docker this container uses stdio (not a web port)
# MCP servers communicate via stdin/stdout, not HTTP
ENV NODE_ENV=production

# The command that runs when the container starts
CMD ["node", "dist/index.js"]