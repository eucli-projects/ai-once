package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	envDataDir      = "FW_APP_DATA_DIR"
	envSessionToken = "FW_APP_SESSION_TOKEN"
	envPort         = "FW_APP_PORT"
	minUsablePort   = 1024
	maxUsablePort   = 65535
)

type runtimeConfig struct {
	DataDir string
	Token   string
	Port    int
}

func parseRuntimeConfig(args []string, lookupEnv func(string) (string, bool)) (runtimeConfig, error) {
	fs := flag.NewFlagSet("ai-once-backend", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	var flagDataDir string
	var flagToken string
	var flagPort string

	fs.StringVar(&flagDataDir, "data-dir", "", "isolated data directory path")
	fs.StringVar(&flagToken, "token", "", "session token for local websocket auth")
	fs.StringVar(&flagPort, "port", "", "loopback port (0 for ephemeral, or 1024-65535)")

	if err := fs.Parse(args); err != nil {
		return runtimeConfig{}, fmt.Errorf("invalid cli arguments: %w", err)
	}
	if fs.NArg() > 0 {
		return runtimeConfig{}, fmt.Errorf("unexpected positional arguments: %v", fs.Args())
	}

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) {
		visited[f.Name] = true
	})

	rawDataDir := ""
	if visited["data-dir"] {
		rawDataDir = strings.TrimSpace(flagDataDir)
	} else if v, ok := lookupEnv(envDataDir); ok {
		rawDataDir = strings.TrimSpace(v)
	}
	if rawDataDir == "" {
		return runtimeConfig{}, errors.New("ai-once backend missing data dir (-data-dir or FW_APP_DATA_DIR)")
	}
	absDataDir, err := filepath.Abs(rawDataDir)
	if err != nil {
		return runtimeConfig{}, fmt.Errorf("resolve data dir failed: %w", err)
	}

	rawToken := ""
	if visited["token"] {
		rawToken = strings.TrimSpace(flagToken)
	} else if v, ok := lookupEnv(envSessionToken); ok {
		rawToken = strings.TrimSpace(v)
	}
	if rawToken == "" {
		return runtimeConfig{}, errors.New("ai-once backend missing session token (-token or FW_APP_SESSION_TOKEN)")
	}

	port := 0
	if visited["port"] {
		parsed, err := parsePortSpec(flagPort, "-port")
		if err != nil {
			return runtimeConfig{}, err
		}
		port = parsed
	} else if v, ok := lookupEnv(envPort); ok && strings.TrimSpace(v) != "" {
		parsed, err := parsePortSpec(v, envPort)
		if err != nil {
			return runtimeConfig{}, err
		}
		port = parsed
	}

	return runtimeConfig{
		DataDir: absDataDir,
		Token:   rawToken,
		Port:    port,
	}, nil
}

func parsePortSpec(raw string, source string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, fmt.Errorf("%s cannot be empty", source)
	}
	port, err := strconv.Atoi(trimmed)
	if err != nil {
		return 0, fmt.Errorf("invalid %s %q: must be an integer", source, raw)
	}
	if port != 0 && (port < minUsablePort || port > maxUsablePort) {
		return 0, fmt.Errorf("invalid %s %d: must be 0 or %d-%d", source, port, minUsablePort, maxUsablePort)
	}
	return port, nil
}
