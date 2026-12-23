# Real-world scenarios

Starts a server in LAN mode, as at home, and does to it what people and networks do: connections lost in the middle of a file, the program killed, 30 devices at once, a 300 MB file, strange file names, strangers on the Wi-Fi, hostile web pages, restarts and damaged settings.

```powershell
cargo build -p localdrop-server
cd tests/scenarios; npm install; npm test
```

Against the Android server: build it with `cd android; .\gradlew :server:devServer`, then set `LOCALDROP_SERVER=android`. `SCENARIO_BIG_MB` changes the size of the big file.
