// The phone's server as a plain Java library, so it can be tested on a PC without an emulator.
plugins {
    `java-library`
}

// Runs the server on a PC for tests/contract, tests/scenarios and tests/ui
val dev: SourceSet by sourceSets.creating {
    compileClasspath += sourceSets.main.get().output
    runtimeClasspath += sourceSets.main.get().output
}

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(17))
    }
}

tasks.withType<JavaCompile>().configureEach {
    // Android 8 (minSdk 26) has the Java 8 class library: refuse newer APIs at compile time
    options.release.set(8)
    options.compilerArgs.add("-Xlint:-options")
}

dependencies {
    implementation("com.google.zxing:core:3.5.3")
    // Part of Android itself, so only needed for compiling and for running on a PC
    compileOnly("org.json:json:20240303")
    "devImplementation"("org.json:json:20240303")
    "devRuntimeOnly"("com.google.zxing:core:3.5.3")
}

tasks.register<Sync>("devServer") {
    description = "Collects everything needed to run the server on a PC into build/dev"
    from(tasks.jar)
    from(tasks.named("devClasses").map { dev.output }) { into("classes") }
    from(dev.runtimeClasspath.filter { it.extension == "jar" })
    into(layout.buildDirectory.dir("dev"))
}
