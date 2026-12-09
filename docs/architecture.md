# Architecture

> Status: stub. To be written.

## Overview
A turtle = Pi Coding Agent + task instructions + a sandbox that limits what it can touch.

## The sandbox boundary
The sandbox technology is **not yet decided** (Docker containers are the leading candidate).
This section will describe what is inside the boundary, what crosses it, and how.

## Components
- **Pi Coding Agent**: the agent runtime.
- **Turtle definition**: instructions, configuration, and permissions for one job.
- **Sandbox**: the isolation layer.
