val melodexVersionName = providers.gradleProperty("melodexVersionName").orElse("0.2.0").get()
val melodexVersionCode = providers.gradleProperty("melodexVersionCode").orElse("2").map(String::toInt).get()
// 应用 ID 可被覆盖,用于**并排安装**一个调试用的测试包
// (例如 ORG_GRADLE_PROJECT_melodexApplicationId=life.nineli.melodex.perf)。
// 默认值与正式包一致,正常构建行为完全不变。
// 为什么需要:正式包用 CI 的 release 签名,本机 debug 签名无法覆盖安装;
// 而卸载正式包会清空登录态/设置/离线缓存。换一个包名并排装,两者数据互不影响。
val melodexApplicationId = providers.gradleProperty("melodexApplicationId").orElse("life.nineli.melodex").get()
val releaseKeystoreFile = providers.environmentVariable("ANDROID_KEYSTORE_FILE").orNull
val releaseKeystorePassword = providers.environmentVariable("ANDROID_KEYSTORE_PASSWORD").orNull
val releaseKeyAlias = providers.environmentVariable("ANDROID_KEY_ALIAS").orNull
val releaseKeyPassword = providers.environmentVariable("ANDROID_KEY_PASSWORD").orNull
val releaseSigningReady = listOf(
    releaseKeystoreFile,
    releaseKeystorePassword,
    releaseKeyAlias,
    releaseKeyPassword,
).all { !it.isNullOrBlank() }

plugins {
    id("com.android.application")
}

android {
    namespace = "life.nineli.melodex"
    compileSdk = 36

    defaultConfig {
        applicationId = melodexApplicationId
        minSdk = 26
        targetSdk = 36
        versionCode = melodexVersionCode
        versionName = melodexVersionName

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (releaseSigningReady) {
            create("release") {
                storeFile = file(checkNotNull(releaseKeystoreFile))
                storePassword = releaseKeystorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            if (releaseSigningReady) {
                signingConfig = signingConfigs.getByName("release")
            }
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }

}

dependencies {
    implementation(project(":capacitor-android"))
    implementation("androidx.appcompat:appcompat:1.8.0")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.media3:media3-exoplayer:1.11.1")
    implementation("androidx.media3:media3-session:1.11.1")

    testImplementation("junit:junit:4.13.2")
}
