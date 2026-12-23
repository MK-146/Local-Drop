import java.util.Properties

plugins {
    id("com.android.application")
}

// Release signing: android/keystore.properties (never committed) or the same names as
// environment variables: storeFile, storePassword, keyAlias, keyPassword
val signing = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
fun signingValue(name: String): String? =
    signing.getProperty(name) ?: System.getenv("LOCALDROP_" + name.uppercase())

base {
    archivesName.set("localdrop")
}

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(17))
    }
}

android {
    namespace = "com.localdrop.host"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.localdrop.host"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }

    signingConfigs {
        if (signingValue("storeFile") != null) {
            create("release") {
                storeFile = rootProject.file(signingValue("storeFile")!!)
                storePassword = signingValue("storePassword")
                keyAlias = signingValue("keyAlias")
                keyPassword = signingValue("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            // Without a key the APK is built unsigned and cannot be installed
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        viewBinding = true
        buildConfig = true
    }
}

dependencies {
    implementation(project(":server"))
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.constraintlayout:constraintlayout:2.2.0")

    // Scans QR codes in the app, offline
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    // Local Offline QR Code Generation (Pure Java)
    implementation("com.google.zxing:core:3.5.3")
}
